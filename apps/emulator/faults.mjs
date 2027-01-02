import { tableResponseHeaders } from '../../packages/azure-data-plane/src/storage-table-filter.mjs';
import { trimFileTrailingDots } from '../../packages/azure-data-plane/src/file-storage-router.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { policyCollection } from '../../packages/azure-control-plane/src/azure-policy.mjs';
import { withArmResponseHeaders } from '../../packages/azure-control-plane/src/server.mjs';
import { localIdentity, normalizeProviderRoute, parseProviderRoute, segments } from '../../packages/azure-control-plane/src/server-support.mjs';

const lower = value => String(value ?? '').toLowerCase();
const storageListeners = ['blob', 'queue', 'table'];
/** Listeners on which an injected response has a known Azure shape. */
export const respondingListeners = ['arm', ...storageListeners, 'keyVault'];
const methods = ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'];
const operations = ['create', 'update', 'delete', 'read', 'list', 'action'];
const effects = ['throttle', 'error', 'delay', 'slowProvisioning', 'failProvisioning'];
const maxDelayMs = 20000, maxHoldMs = 3600000;

// Default code and message by surface and status. The doc says which come from a capture and which from Azure documentation.
const armErrors = {
  500: ['InternalServerError', () => `Encountered an internal server error. The tracking activity id is '${randomUUID()}', correlation id is '${randomUUID()}'.`],
  502: ['BadGateway', () => 'The gateway received an invalid response from the resource provider.'],
  503: ['ServiceUnavailable', () => 'The service is temporarily unavailable. Please retry the request later.'],
  504: ['GatewayTimeout', () => 'The gateway did not receive a response from the resource provider within the specified time period.'],
};
const storageErrors = {
  500: ['InternalError', () => 'Server encountered an internal error. Please try again after some time.'],
  503: ['ServerBusy', () => 'The server is currently unable to receive requests. Please retry your request.'],
};
const errorDefaults = { arm: armErrors, blob: storageErrors, queue: storageErrors, table: storageErrors, keyVault: {} };

export class FaultPlanError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => { throw new FaultPlanError('InvalidFaultPlan', message); };
const unsupported = message => { throw new FaultPlanError('UnsupportedFault', message); };

// Handlers compare whole lowercased names. That turns a capital sigma into either small one, depending on what follows, so both small ones count as one letter.
const fold = character => lower(character).replace('\u03c2', '\u03c3');
// Lowercasing U+0130 gives an i and a combining dot, so a handler takes the one character and the two for the same name.
const dot = '\u0307', dottedI = `i${dot}`;

/** Splits a pattern at each `*` into runs of folded literal characters, with null for `?`. A backslash makes the next character literal. */
function patternPieces(pattern) {
  const pieces = [[]], symbols = [...pattern];
  for (let index = 0; index < symbols.length; index += 1) {
    const piece = pieces.at(-1);
    if (symbols[index] === '*') pieces.push([]);
    else if (symbols[index] === '?') piece.push(null);
    else if (symbols[index] === dot && piece.at(-1) === 'i') piece[piece.length - 1] = dottedI;
    else piece.push(fold(symbols[index] === '\\' ? symbols[index += 1] : symbols[index]));
  }
  return pieces;
}

/** Looks for each run once from left to right, so a long path cannot make it backtrack. */
function glob(pattern) {
  const [first, ...middle] = patternPieces(pattern), last = middle.pop();
  return { test(value) {
    const characters = Array.from(String(value), fold), { length } = characters;
    // Where the run ends when it starts here, or -1.
    const at = (piece, start) => {
      let index = start;
      for (const symbol of piece) {
        if (index >= length) return -1;
        if (symbol === null || symbol === characters[index]) index += 1;
        else if (symbol === dottedI && characters[index] === 'i' && characters[index + 1] === dot) index += 2;
        else return -1;
      }
      return index;
    };
    let from = at(first, 0);
    if (from < 0 || !last) return from === length;
    for (const piece of middle) {
      let end = at(piece, from);
      while (end < 0 && from < length) end = at(piece, from += 1);
      if (end < 0) return false;
      from = end;
    }
    // A literal can take two characters of the value, so the last run has more than one possible start.
    for (let start = Math.max(from, length - 2 * last.length); start <= length; start += 1) if (at(last, start) === length) return true;
    return false;
  } };
}

// Mulberry32: small, fast and the same on every platform.
function generator(seed, index) {
  let state = createHash('sha256').update(`${JSON.stringify(seed)}\n${index}`).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function known(object, allowed, where) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) invalid(`${where} must be an object.`);
  const extra = Object.keys(object).filter(key => !allowed.includes(key));
  if (extra.length) invalid(`${where} has unknown field '${extra[0]}'. Known fields: ${allowed.join(', ')}.`);
}
function list(value, where, check) {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length || items.some(item => typeof item !== 'string' || !item)) invalid(`${where} must be a string or a list of strings.`);
  return items.map(item => check(item) ?? invalid(`${where} has unknown value '${item}'.`));
}
function whole(value, where, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) invalid(`${where} must be a whole number from ${min} to ${max}.`);
  return value;
}
const text = (value, where, max = 1024) => (typeof value === 'string' && value && value.length <= max ? value : invalid(`${where} must be a string of 1 to ${max} characters.`));

function globText(value, where, max) {
  // An escaped character stands for itself, so it is replaced by one that cannot be part of a percent-escape.
  const rest = text(value, where, max).replace(/\\[*?%/\\]/g, ' ');
  if (rest.includes('\\')) invalid(`${where} has a backslash that escapes nothing. Write \\*, \\?, \\%, \\/ or \\\\ for the literal character.`);
  if (/%[0-9a-f]{2}/i.test(rest)) invalid(`${where} has a percent-escape. Rules are matched on decoded text: write the character itself, or \\% for a literal percent sign.`);
  if (rest !== '/' && rest.endsWith('/')) invalid(`${where} ends in a slash. Rules are matched without a trailing slash: leave it out, or write \\/ for a name that ends in one.`);
  return value;
}

function parseRule(rule, index, listenerNames) {
  const where = `rules[${index}]`;
  known(rule, ['id', 'match', 'effect', 'probability', 'times', 'afterMatches', 'forSeconds', 'untilSeconds'], where);
  const id = rule.id ?? `rule-${index + 1}`;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) invalid(`${where}.id must be 1 to 64 letters, digits, dots, underscores or hyphens.`);
  const match = rule.match ?? {};
  known(match, ['listener', 'method', 'resourceType', 'resourceName', 'operation', 'path'], `${where}.match`);
  const parsed = { id, match: {} };
  if (match.listener !== undefined) parsed.match.listener = list(match.listener, `${where}.match.listener`, item => (listenerNames.includes(item) ? item : null));
  if (match.method !== undefined) parsed.match.method = list(match.method, `${where}.match.method`, item => (methods.includes(item.toUpperCase()) ? item.toUpperCase() : null));
  if (match.operation !== undefined) parsed.match.operation = list(match.operation, `${where}.match.operation`, item => (operations.includes(item) ? item : null));
  if (match.resourceType !== undefined) parsed.match.resourceType = list(match.resourceType, `${where}.match.resourceType`, item => (/^[A-Za-z0-9.]+(\/[A-Za-z0-9]+)+$/.test(item) ? item : null));
  if (match.resourceName !== undefined) parsed.match.resourceName = globText(match.resourceName, `${where}.match.resourceName`, 256);
  if (match.path !== undefined) parsed.match.path = globText(match.path, `${where}.match.path`);

  const effect = rule.effect;
  if (!effect || typeof effect !== 'object' || !effects.includes(effect.type)) invalid(`${where}.effect.type must be one of: ${effects.join(', ')}.`);
  const { type } = effect, at = `${where}.effect`;
  const listeners = parsed.match.listener ?? null;
  const armOnly = ['resourceType', 'resourceName', 'operation'].filter(name => parsed.match[name] !== undefined);
  if (armOnly.length && listeners && !listeners.includes('arm')) {
    unsupported(`${where}.match.${armOnly[0]} is matched on the management API only, and match.listener does not include 'arm'.`);
  }
  parsed.effect = { type };
  if (type === 'throttle' || type === 'error') {
    known(effect, type === 'throttle' ? ['type', 'retryAfterSeconds', 'code', 'message'] : ['type', 'status', 'code', 'message'], at);
    if (!listeners) unsupported(`${at}: '${type}' needs match.listener, because the error shape differs by surface. Supported listeners: ${respondingListeners.join(', ')}.`);
    const refused = listeners.filter(name => !respondingListeners.includes(name));
    if (refused.length) unsupported(`${at}: '${type}' is not supported on listener '${refused[0]}'. Supported listeners: ${respondingListeners.join(', ')}.`);
    if (effect.code !== undefined) parsed.effect.code = text(effect.code, `${at}.code`, 128);
    if (effect.message !== undefined) parsed.effect.message = text(effect.message, `${at}.message`);
    if (type === 'throttle') {
      if (effect.retryAfterSeconds !== undefined) {
        const storage = listeners.find(name => storageListeners.includes(name));
        if (storage) unsupported(`${at}.retryAfterSeconds is not supported on listener '${storage}': Azure Storage answers throttling with 503 ServerBusy and no Retry-After header.`);
        parsed.effect.retryAfterSeconds = whole(effect.retryAfterSeconds, `${at}.retryAfterSeconds`, 0, 86400);
      }
    } else {
      parsed.effect.status = whole(effect.status, `${at}.status`, 400, 599);
      const bare = listeners.find(name => !errorDefaults[name][parsed.effect.status]);
      if (bare && (parsed.effect.code === undefined || parsed.effect.message === undefined)) {
        unsupported(`${at}: there is no default Azure error for status ${parsed.effect.status} on listener '${bare}'. Give effect.code and effect.message.`);
      }
    }
  } else if (type === 'delay') {
    known(effect, ['type', 'ms', 'minMs', 'maxMs'], at);
    if (effect.ms !== undefined) {
      if (effect.minMs !== undefined || effect.maxMs !== undefined) invalid(`${at} takes either ms or minMs with maxMs.`);
      parsed.effect.ms = whole(effect.ms, `${at}.ms`, 0, maxDelayMs);
    } else {
      parsed.effect.minMs = whole(effect.minMs, `${at}.minMs`, 0, maxDelayMs);
      parsed.effect.maxMs = whole(effect.maxMs, `${at}.maxMs`, parsed.effect.minMs, maxDelayMs);
    }
  } else {
    const failing = type === 'failProvisioning';
    known(effect, ['type', 'durationMs', 'provisioningState', 'retryAfterSeconds', ...(failing ? ['code', 'message'] : [])], at);
    if (listeners && (listeners.length !== 1 || listeners[0] !== 'arm')) unsupported(`${at}: '${type}' is supported on listener 'arm' only.`);
    if (parsed.match.method && (parsed.match.method.length !== 1 || parsed.match.method[0] !== 'PUT')) unsupported(`${at}: '${type}' applies to PUT of a resource only, so match.method can only be PUT.`);
    const other = parsed.match.operation?.find(name => !['create', 'update'].includes(name));
    if (other) unsupported(`${at}: '${type}' applies to create and update only, not to operation '${other}'.`);
    parsed.effect.durationMs = failing && effect.durationMs === undefined ? 0 : whole(effect.durationMs, `${at}.durationMs`, failing ? 0 : 1, maxHoldMs);
    if (effect.provisioningState !== undefined) {
      if (typeof effect.provisioningState !== 'string' || !/^[A-Za-z]{1,64}$/.test(effect.provisioningState) || ['succeeded', 'failed', 'canceled'].includes(lower(effect.provisioningState))) {
        invalid(`${at}.provisioningState must be a non-terminal state name of letters, such as Creating.`);
      }
      parsed.effect.provisioningState = effect.provisioningState;
    }
    parsed.effect.retryAfterSeconds = effect.retryAfterSeconds === undefined ? 1 : whole(effect.retryAfterSeconds, `${at}.retryAfterSeconds`, 0, 3600);
    if (failing) {
      parsed.effect.code = text(effect.code, `${at}.code`, 128);
      parsed.effect.message = text(effect.message, `${at}.message`);
    }
  }

  if (rule.probability !== undefined) {
    if (typeof rule.probability !== 'number' || !(rule.probability > 0 && rule.probability <= 1)) invalid(`${where}.probability must be a number above 0 and at most 1.`);
    parsed.probability = rule.probability;
  }
  if (rule.times !== undefined) parsed.times = whole(rule.times, `${where}.times`, 1, 1e9);
  if (rule.afterMatches !== undefined) parsed.afterMatches = whole(rule.afterMatches, `${where}.afterMatches`, 0, 1e9);
  for (const name of ['forSeconds', 'untilSeconds']) {
    if (rule[name] === undefined) continue;
    if (typeof rule[name] !== 'number' || !(rule[name] > 0 && rule[name] <= 86400 * 30)) invalid(`${where}.${name} must be a number of seconds above 0.`);
    parsed[name] = rule[name];
  }
  return parsed;
}

/** Checks a fault plan as sent and returns it in the form it is stored and returned. Throws FaultPlanError. */
export function parseFaultPlan(body, listenerNames) {
  known(body, ['seed', 'rules'], 'The fault plan');
  const seed = body.seed ?? 0;
  if (!(Number.isSafeInteger(seed) || (typeof seed === 'string' && seed.length <= 128))) invalid('seed must be a whole number or a string of at most 128 characters.');
  if (!Array.isArray(body.rules) || body.rules.length > 100) invalid('rules must be a list of at most 100 rules.');
  const rules = body.rules.map((rule, index) => parseRule(rule, index, listenerNames));
  const repeated = rules.find((rule, index) => rules.findIndex(other => other.id === rule.id) !== index);
  if (repeated) invalid(`Rule id '${repeated.id}' is used more than once.`);
  return { seed, rules };
}

// A slash decoded from inside a segment stays encoded where the handler does not read it as a separator.
const joined = parts => `/${parts.map(part => part.replaceAll('/', '%2F')).join('/')}`;
const decoded = segment => { try { return decodeURIComponent(segment); } catch { return segment; } };

/** The segments of a management path. The lock and policy handlers read an encoded slash in the scope before their own section as a separator. */
function armSegments(pathname) {
  const parts = segments(pathname), words = parts.map(lower);
  const at = words.findLastIndex((word, index) => word === 'providers' && (words[index + 1] === 'microsoft.policyinsights'
    || (words[index + 1] === 'microsoft.authorization' && (words[index + 2] === 'locks' || policyCollection(words[index + 2])))));
  return at < 0 ? parts : [...parts.slice(0, at).join('/').split('/').filter(Boolean), ...parts.slice(at)];
}

/** The one spelling of a request path that rules are matched on: what the listener's handler resolves the path to. Null when the handler refuses the path. */
function canonicalPath(listener, method, pathname, host, allowTrailingDot) {
  if (listener === 'arm') {
    try {
      const parts = armSegments(pathname), route = normalizeProviderRoute(parseProviderRoute(`/${parts.map(encodeURIComponent).join('/')}`));
      return route?.typePath ? `${joined(['subscriptions', route.subscriptionId, 'resourceGroups', route.resourceGroupName, 'providers', route.providerNamespace])}/${route.typePath}`
        : joined(parts);
    } catch { return null; }
  }
  if (listener === 'table') {
    // The table handler matches the path as sent, and decodes only an entity address and the table an entity is inserted into.
    const path = pathname.replace(/^\/+/, '').replace(method === 'GET' ? /\(\)$/ : /^Tables\(\)$/, match => match.slice(0, -2));
    if (method === 'POST') return `/${decoded(path)}`;
    const entity = /^([^()]+)\(PartitionKey='((?:[^']|'')*)',RowKey='((?:[^']|'')*)'\)$/.exec(path);
    if (!entity) return `/${path}`;
    const [name, partition, row] = entity.slice(1).map(part => decoded(part).replaceAll("''", "'").replaceAll("'", "''"));
    return `/${name}(PartitionKey='${partition}',RowKey='${row}')`;
  }
  let parts = pathname.split('/').filter(Boolean).map(decoded);
  if (listener === 'file' && allowTrailingDot !== 'true') {
    for (let index = 1; index < parts.length; index++) parts[index] = trimFileTrailingDots(parts[index]);
  }
  if (listener !== 'blob') return joined(parts);
  // The handler also takes `/<account>/default/<container>/...`, and reads a blob name with its slashes encoded or not.
  if (parts.length >= 3 && lower(parts[0]) === lower(host).split('.')[0] && lower(parts[1]) === 'default') parts = parts.slice(2);
  return [joined(parts.slice(0, 1)), ...parts.slice(1)].join('/');
}

/** What a management request addresses, from its canonical path: resource type, full name, and the operation kind. Null outside subscription paths. */
function armTarget(method, path, store) {
  const parts = path.split('/').slice(1);
  if (lower(parts[0]) !== 'subscriptions' || !parts[1]) return null;
  // Type words stand at even positions, so a resource or group named 'providers' is not taken for the start of a section.
  const providers = parts.findLastIndex((part, index) => index % 2 === 0 && index <= parts.length - 3 && lower(part) === 'providers');
  let type, name, key = lower(`/${parts.join('/')}`), exists;
  if (providers < 0) {
    if (parts.length === 2) [type, name] = ['Microsoft.Resources/subscriptions', parts[1]];
    else if (lower(parts[2]) === 'resourcegroups' && parts.length <= 4) [type, name] = ['Microsoft.Resources/resourceGroups', parts[3] ?? null];
    else return null;
    exists = () => parts.length === 2 || store.resourceGroups.has(key);
  } else {
    const rest = parts.slice(providers + 2);
    if (!parts[providers + 1] || !rest.length) return null;
    if (method === 'POST' && rest.length % 2 === 1 && rest.length >= 3) { rest.pop(); key = key.slice(0, key.lastIndexOf('/')); }
    const types = rest.filter((_, index) => index % 2 === 0), names = rest.filter((_, index) => index % 2 === 1);
    type = `${parts[providers + 1]}/${types.join('/')}`;
    name = names.length === types.length ? names.join('/') : null;
    exists = () => store.resources.has(key) || store.deployments.has(key);
  }
  const operation = method === 'POST' ? 'action' : method === 'DELETE' ? 'delete' : method === 'PATCH' ? 'update'
    : method === 'PUT' ? (exists() ? 'update' : 'create') : name === null ? 'list' : 'read';
  return { type, name, operation };
}

const armKind = method => (['GET', 'HEAD'].includes(method) ? 'read' : method === 'DELETE' ? 'delete' : 'write');

function sendArm(req, res, status, error, headers = {}) {
  withArmResponseHeaders(req, res);
  const payload = JSON.stringify({ error }, null, 2);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers }).end(payload);
}

function sendStorage(listener, req, res, status, { code, message }) {
  const requestId = randomUUID(), detail = `${message}\nRequestId:${requestId}\nTime:${new Date().toISOString()}`;
  const common = { 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: new Date().toUTCString() };
  let body, headers;
  if (listener === 'table') {
    let format = 'application/atom+xml';
    try { format = new URL(req.url, 'http://localhost').searchParams.get('$format') ?? req.headers.accept ?? format; } catch { /* keep the default */ }
    body = JSON.stringify({ 'odata.error': { code, message: { lang: 'en-US', value: detail } } });
    headers = { ...tableResponseHeaders(format), ...common };
  } else {
    const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    // A HEAD error has no body, as on the storage listeners themselves.
    body = req.method === 'HEAD' ? '' : `<?xml version="1.0" encoding="utf-8"?><Error><Code>${escape(code)}</Code><Message>${escape(detail)}</Message></Error>`;
    headers = { ...(body ? { 'content-type': 'application/xml' } : {}), 'x-ms-error-code': code, ...common };
  }
  res.writeHead(status, { 'content-length': String(Buffer.byteLength(body)), ...headers }).end(body);
}

function sendKeyVault(res, status, error, headers = {}) {
  const payload = JSON.stringify({ error }, null, 2);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers }).end(payload);
}

/** Writes the injected answer of a throttle or error effect in the shape of the listener's own errors. */
function respond(effect, { listener, req, res, path, principal }) {
  const custom = effect.code !== undefined && effect.message !== undefined ? { code: effect.code, message: effect.message } : null;
  const merged = fallback => ({ code: effect.code ?? fallback.code, message: effect.message ?? fallback.message });
  if (effect.type === 'error') {
    const [code, message] = errorDefaults[listener][effect.status] ?? [];
    const error = custom ?? merged({ code, message: message() });
    if (listener === 'arm') return sendArm(req, res, effect.status, error);
    if (listener === 'keyVault') return sendKeyVault(res, effect.status, error);
    return sendStorage(listener, req, res, effect.status, error);
  }
  if (listener === 'arm') {
    const seconds = effect.retryAfterSeconds ?? 5, subscription = /^\/subscriptions\/([^/]+)/i.exec(path)[1];
    return sendArm(req, res, 429, merged({ code: 'SubscriptionRequestsThrottled',
      message: `Number of '${armKind(req.method)}' requests for subscription '${subscription}' actor '${principal?.objectId ?? localIdentity.objectId}' exceeded. `
        + `Please try again after '${seconds}' seconds after additional tokens are available. Refer to https://aka.ms/arm-throttling for additional information.` }),
    { 'retry-after': String(seconds) });
  }
  if (listener === 'keyVault') {
    return sendKeyVault(res, 429, merged({ code: 'Throttled', message: 'Request was not processed because too many requests were received. Reason: VaultRequestTypeLimitReached' }),
      effect.retryAfterSeconds === undefined ? {} : { 'retry-after': String(effect.retryAfterSeconds) });
  }
  return sendStorage(listener, req, res, 503, merged({ code: 'ServerBusy', message: 'Operations per second is over the account limit.' }));
}

/**
 * A fault plan in effect. `request` decides for a request as it arrives and `provisioning` for a resource write as the
 * management API stores it. Each rule has its own counters and its own generator, advanced only by requests that match
 * the rule and that no earlier rule fired on. Without time-window rules the decisions depend on the order of requests
 * and not on the clock or on requests that match nothing.
 */
export function createFaultPlan({ seed, rules }, { store, now = Date.now } = {}) {
  const compiled = rules.map(rule => ({
    rule, provisioning: ['slowProvisioning', 'failProvisioning'].includes(rule.effect.type),
    listeners: rule.match.listener ?? null, methods: rule.match.method ?? null, operations: rule.match.operation ?? null,
    types: rule.match.resourceType?.map(lower) ?? null,
    name: rule.match.resourceName === undefined ? null : glob(rule.match.resourceName),
    path: rule.match.path === undefined ? null : glob(rule.match.path),
  }));
  const setAt = new Date().toISOString();
  let startedAt, states;
  const restart = () => {
    startedAt = now();
    states = compiled.map((_, index) => ({ matches: 0, hits: 0, firstMatchAt: null, random: generator(seed, index) }));
  };
  restart();

  function due({ rule }, state) {
    const time = now();
    if (rule.untilSeconds !== undefined && time - startedAt >= rule.untilSeconds * 1000) return false;
    if (rule.forSeconds !== undefined && state.firstMatchAt !== null && time - state.firstMatchAt >= rule.forSeconds * 1000) return false;
    state.firstMatchAt ??= time;
    state.matches += 1;
    const position = state.matches - (rule.afterMatches ?? 0);
    if (position < 1 || (rule.times !== undefined && position > rule.times)) return false;
    if (rule.probability !== undefined && rule.probability < 1 && state.random() >= rule.probability) return false;
    state.hits += 1;
    return true;
  }
  const targeted = (entry, target) => (!entry.types || entry.types.includes(lower(target.type)))
    && (!entry.name || (target.name !== null && entry.name.test(target.name)))
    && (!entry.operations || entry.operations.includes(target.operation));

  return {
    restart,
    hasProvisioning: compiled.some(entry => entry.provisioning),
    /** For a request as it arrives: null, { rule, effect, delayMs } or { rule, effect, respond }. */
    request({ listener, method, pathname, host, allowTrailingDot, credentialed = true }) {
      const path = canonicalPath(listener, method, pathname, host, allowTrailingDot);
      if (path === null) return null;
      let target;
      for (const [index, entry] of compiled.entries()) {
        if (entry.provisioning) continue;
        const { effect } = entry.rule;
        if (entry.listeners && !entry.listeners.includes(listener)) continue;
        if (entry.methods && !entry.methods.includes(method)) continue;
        if (entry.path && !entry.path.test(path)) continue;
        if (entry.types || entry.name || entry.operations) {
          if (listener !== 'arm') continue;
          if (target === undefined) target = armTarget(method, path, store());
          if (!target || !targeted(entry, target)) continue;
        }
        // Azure authenticates before it throttles or fails, so a request without credentials gets the listener's own answer.
        if (effect.type !== 'delay' && !credentialed) continue;
        // The default throttling message names the subscription, so other management paths are left alone.
        if (effect.type === 'throttle' && listener === 'arm' && !/^\/subscriptions\/[^/]+/i.test(path)) continue;
        if (!due(entry, states[index])) continue;
        if (effect.type !== 'delay') return { rule: entry.rule.id, effect: effect.type, respond: context => respond(effect, { ...context, path }) };
        const delayMs = effect.ms ?? effect.minMs + Math.floor(states[index].random() * (effect.maxMs - effect.minMs + 1));
        return { rule: entry.rule.id, effect: effect.type, delayMs };
      }
      return null;
    },
    /** For a resource write the management API has just stored: null or what to hold it with. */
    provisioning({ resourceId, resourceType, created, template = false }) {
      const rest = resourceId.slice(lower(resourceId).lastIndexOf('/providers/') + 11).split('/').slice(1);
      const target = { type: resourceType, name: rest.filter((_, index) => index % 2 === 1).join('/'), operation: created ? 'create' : 'update' };
      for (const [index, entry] of compiled.entries()) {
        if (!entry.provisioning) continue;
        const { effect } = entry.rule, failing = effect.type === 'failProvisioning';
        // A template deployment answers when it has finished, so there is no polling in which a slow resource could be seen.
        if (template && !failing) continue;
        if ((entry.path && !entry.path.test(resourceId)) || !targeted(entry, target) || !due(entry, states[index])) continue;
        return { rule: entry.rule.id, effect: effect.type, state: effect.provisioningState ?? null, durationMs: template ? 0 : effect.durationMs,
          retryAfterSeconds: effect.retryAfterSeconds, error: failing ? { code: effect.code, message: effect.message } : null };
      }
      return null;
    },
    describe() {
      return { seed, setAt, rules: rules.map((rule, index) => ({ ...rule, matches: states[index].matches, hits: states[index].hits })) };
    },
  };
}
