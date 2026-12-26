import { createHash } from 'node:crypto';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

export class RouteConditionError extends Error {}

const keywords = new Set(['and', 'or', 'not', 'true', 'false', 'null']);

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'" || ch === '"') {
      let value = '';
      i++;
      while (i < text.length) {
        if (text[i] === ch && text[i + 1] === ch) { value += ch; i += 2; continue; }
        if (text[i] === ch) break;
        if (text[i] === '\\' && i + 1 < text.length) { value += text[i + 1]; i += 2; continue; }
        value += text[i++];
      }
      if (text[i] !== ch) throw new RouteConditionError('Unterminated string literal.');
      i++;
      tokens.push({ type: 'string', value });
      continue;
    }
    const number = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) { tokens.push({ type: 'number', value: Number(number[0]) }); i += number[0].length; continue; }
    // System property names such as $iothub-enqueuedtime contain hyphens.
    const ident = /^(\$[A-Za-z0-9_-]+|[A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i));
    if (ident) {
      const lower = ident[0].toLowerCase();
      tokens.push(keywords.has(lower) ? { type: lower } : { type: 'ident', value: ident[0] });
      i += ident[0].length;
      continue;
    }
    const op = /^(<>|!=|<=|>=|=|<|>|\(|\)|,|\.|\[|\]|\+|-|\*|\/|%)/.exec(text.slice(i));
    if (op) { tokens.push({ type: op[0] }); i += op[0].length; continue; }
    throw new RouteConditionError(`Unexpected character '${ch}' in route condition.`);
  }
  return tokens;
}

const functions = {
  is_defined: [1, v => v !== undefined],
  is_null: [1, v => v === undefined ? undefined : v === null],
  is_bool: [1, v => v === undefined ? undefined : typeof v === 'boolean'],
  is_number: [1, v => v === undefined ? undefined : typeof v === 'number'],
  is_string: [1, v => v === undefined ? undefined : typeof v === 'string'],
  is_object: [1, v => v === undefined ? undefined : v !== null && typeof v === 'object' && !Array.isArray(v)],
  is_array: [1, v => v === undefined ? undefined : Array.isArray(v)],
  is_primitive: [1, v => v === undefined ? undefined : v === null || ['string', 'number', 'boolean'].includes(typeof v)],
  starts_with: [2, (s, p) => typeof s === 'string' && typeof p === 'string' ? s.startsWith(p) : undefined],
  ends_with: [2, (s, p) => typeof s === 'string' && typeof p === 'string' ? s.endsWith(p) : undefined],
  contains: [2, (s, p) => typeof s === 'string' && typeof p === 'string' ? s.includes(p) : undefined],
  index_of: [2, (s, p) => typeof s === 'string' && typeof p === 'string' ? s.indexOf(p) : undefined],
  lower: [1, s => typeof s === 'string' ? s.toLowerCase() : undefined],
  upper: [1, s => typeof s === 'string' ? s.toUpperCase() : undefined],
  length: [1, s => typeof s === 'string' ? s.length : undefined],
  substring: [3, (s, start, len) => typeof s === 'string' && typeof start === 'number' && typeof len === 'number' ? s.substr(start, len) : undefined],
  concat: [-1, (...parts) => parts.every(p => typeof p === 'string') ? parts.join('') : undefined],
  abs: [1, n => typeof n === 'number' ? Math.abs(n) : undefined],
  ceiling: [1, n => typeof n === 'number' ? Math.ceil(n) : undefined],
  floor: [1, n => typeof n === 'number' ? Math.floor(n) : undefined],
  round: [1, n => typeof n === 'number' ? Math.round(n) : undefined],
  sign: [1, n => typeof n === 'number' ? Math.sign(n) : undefined],
  square: [1, n => typeof n === 'number' ? n * n : undefined],
  power: [2, (a, b) => typeof a === 'number' && typeof b === 'number' ? a ** b : undefined],
  exp: [1, n => typeof n === 'number' ? Math.exp(n) : undefined],
};

function compare(op, a, b) {
  if (a === undefined || b === undefined) return undefined;
  if (op === '=' || op === '!=' || op === '<>') {
    if (a === null || b === null) return (a === b) === (op === '=');
    if (typeof a !== typeof b || typeof a === 'object') return undefined;
    return (a === b) === (op === '=');
  }
  if (typeof a !== typeof b || !['number', 'string'].includes(typeof a)) return undefined;
  if (op === '<') return a < b;
  if (op === '>') return a > b;
  if (op === '<=') return a <= b;
  return a >= b;
}

function arithmetic(op, a, b) {
  if (typeof a !== 'number' || typeof b !== 'number') return undefined;
  if (op === '+') return a + b;
  if (op === '-') return a - b;
  if (op === '*') return a * b;
  if (b === 0) return undefined;
  return op === '/' ? a / b : a % b;
}

class Parser {
  constructor(tokens) { this.tokens = tokens; this.i = 0; }
  peek() { return this.tokens[this.i]?.type; }
  take(type) {
    const token = this.tokens[this.i];
    if (type && token?.type !== type) throw new RouteConditionError(`Expected '${type}' in route condition.`);
    this.i++;
    return token;
  }
  parse() {
    const node = this.or();
    if (this.i < this.tokens.length) throw new RouteConditionError('Unexpected trailing tokens in route condition.');
    return node;
  }
  or() {
    let left = this.and();
    while (this.peek() === 'or') { this.take(); const right = this.and(); const l = left; left = ctx => { const a = l(ctx); if (a === true) return true; const b = right(ctx); return b === true ? true : (a === false && b === false ? false : undefined); }; }
    return left;
  }
  and() {
    let left = this.not();
    while (this.peek() === 'and') { this.take(); const right = this.not(); const l = left; left = ctx => { const a = l(ctx); if (a === false) return false; const b = right(ctx); return b === false ? false : (a === true && b === true ? true : undefined); }; }
    return left;
  }
  not() {
    if (this.peek() === 'not') { this.take(); const inner = this.not(); return ctx => { const v = inner(ctx); return typeof v === 'boolean' ? !v : undefined; }; }
    return this.comparison();
  }
  comparison() {
    const left = this.additive();
    const op = this.peek();
    if (['=', '!=', '<>', '<', '>', '<=', '>='].includes(op)) {
      this.take();
      const right = this.additive();
      return ctx => compare(op, left(ctx), right(ctx));
    }
    return left;
  }
  additive() {
    let left = this.multiplicative();
    while (['+', '-'].includes(this.peek())) { const op = this.take().type; const right = this.multiplicative(); const l = left; left = ctx => arithmetic(op, l(ctx), right(ctx)); }
    return left;
  }
  multiplicative() {
    let left = this.unary();
    while (['*', '/', '%'].includes(this.peek())) { const op = this.take().type; const right = this.unary(); const l = left; left = ctx => arithmetic(op, l(ctx), right(ctx)); }
    return left;
  }
  unary() {
    if (this.peek() === '-') { this.take(); const inner = this.unary(); return ctx => { const v = inner(ctx); return typeof v === 'number' ? -v : undefined; }; }
    return this.primary();
  }
  primary() {
    const token = this.take();
    if (!token) throw new RouteConditionError('Unexpected end of route condition.');
    if (token.type === 'number' || token.type === 'string') return () => token.value;
    if (token.type === 'true') return () => true;
    if (token.type === 'false') return () => false;
    if (token.type === 'null') return () => null;
    if (token.type === '(') { const inner = this.or(); this.take(')'); return inner; }
    if (token.type !== 'ident') throw new RouteConditionError(`Unexpected '${token.type}' in route condition.`);
    if (this.peek() === '(') {
      const fn = functions[token.value.toLowerCase()];
      if (!fn) throw new RouteConditionError(`Unknown function '${token.value}' in route condition.`);
      this.take('(');
      const args = [];
      if (this.peek() !== ')') { args.push(this.or()); while (this.peek() === ',') { this.take(); args.push(this.or()); } }
      this.take(')');
      if (fn[0] >= 0 && args.length !== fn[0]) throw new RouteConditionError(`Function '${token.value}' expects ${fn[0]} arguments.`);
      return ctx => fn[1](...args.map(arg => arg(ctx)));
    }
    const path = [];
    while (this.peek() === '.' || this.peek() === '[') {
      if (this.take().type === '.') {
        const segment = this.take();
        if (segment?.type !== 'ident' && !keywords.has(segment?.type)) throw new RouteConditionError('Expected a property name after \'.\'.');
        path.push(segment.value ?? segment.type);
      } else {
        const index = this.take();
        if (index?.type !== 'number' && index?.type !== 'string') throw new RouteConditionError('Expected an index inside [].');
        this.take(']');
        path.push(index.value);
      }
    }
    const name = token.value;
    return ctx => walk(ctx.resolve(name), path);
  }
}

function walk(value, path) {
  let current = value;
  for (const segment of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

export function compileRouteCondition(condition) {
  const text = String(condition ?? 'true').trim() || 'true';
  const evaluate = new Parser(tokenize(text)).parse();
  return ctx => evaluate(ctx) === true;
}

const systemPropertyNames = {
  $contenttype: 'contentType',
  $contentencoding: 'contentEncoding',
  $messageid: 'messageId',
  $correlationid: 'correlationId',
  $userid: 'userId',
  $to: 'to',
  $connectiondeviceid: 'connectionDeviceId',
  '$iothub-connection-device-id': 'connectionDeviceId',
  $connectionmoduleid: 'connectionModuleId',
  $connectiondevicegenerationid: 'connectionDeviceGenerationId',
  $connectionauthmethod: 'connectionAuthMethod',
  '$iothub-enqueuedtime': 'enqueuedTime',
  '$dt-dataschema': 'dataSchema',
  '$dt-subject': 'subject',
};

export function messageBodyIsJson(message) {
  const type = String(message.systemProperties.contentType ?? '').toLowerCase();
  const encoding = String(message.systemProperties.contentEncoding ?? '').toLowerCase();
  return type.split(';')[0].trim() === 'application/json' && ['utf-8', 'utf-16', 'utf-32'].includes(encoding);
}

function parsedBody(message) {
  if (!messageBodyIsJson(message)) return undefined;
  try {
    return parseBoundedJson(message.body.toString('utf8'));
  } catch {
    return undefined;
  }
}

export function routeContext(message, twin, hubName) {
  let body;
  let bodyParsed = false;
  return {
    resolve(name) {
      const lower = name.toLowerCase();
      if (lower === '$body') {
        if (!bodyParsed) { body = parsedBody(message); bodyParsed = true; }
        return body;
      }
      if (lower === '$twin') return twin ? { tags: twin.tags, properties: twin.properties } : undefined;
      if (lower === '$iothubname') return hubName;
      if (name.startsWith('$')) {
        const key = systemPropertyNames[lower];
        return key ? message.systemProperties[key] : undefined;
      }
      return Object.hasOwn(message.properties, name) ? message.properties[name] : undefined;
    },
  };
}

export function parseConnectionString(text) {
  const fields = {};
  for (const part of String(text ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) fields[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim();
  }
  return fields;
}

function hostLabel(uri) {
  try {
    return new URL(String(uri)).hostname.split('.')[0] || null;
  } catch {
    return null;
  }
}

export function messagingTarget(endpoint) {
  const fields = parseConnectionString(endpoint.connectionString);
  const namespaceName = hostLabel(fields.endpoint ?? endpoint.endpointUri);
  const entityPath = fields.entitypath ?? endpoint.entityPath ?? null;
  return namespaceName && entityPath ? { namespaceName, entityPath } : null;
}

export function storageTarget(endpoint) {
  const fields = parseConnectionString(endpoint.connectionString);
  const accountName = fields.accountname ?? hostLabel(endpoint.endpointUri);
  return accountName && endpoint.containerName ? { accountName, containerName: endpoint.containerName } : null;
}

export function partitionFor(deviceId, partitionCount) {
  const hash = createHash('sha256').update(String(deviceId)).digest();
  return hash.readUInt32BE(0) % Math.max(1, partitionCount);
}

const pad = value => String(value).padStart(2, '0');

export function storageBlobName(format, { hubName, partition, time }) {
  const date = new Date(time);
  return String(format || '{iothub}/{partition}/{YYYY}/{MM}/{DD}/{HH}/{mm}')
    .replaceAll('{iothub}', hubName)
    .replaceAll('{partition}', String(partition))
    .replaceAll('{YYYY}', String(date.getUTCFullYear()))
    .replaceAll('{MM}', pad(date.getUTCMonth() + 1))
    .replaceAll('{DD}', pad(date.getUTCDate()))
    .replaceAll('{HH}', pad(date.getUTCHours()))
    .replaceAll('{mm}', pad(date.getUTCMinutes()));
}

export function compileRouting(routing = {}) {
  const errors = [];
  const routes = [];
  for (const route of Array.isArray(routing?.routes) ? routing.routes : []) {
    if (route?.isEnabled === false || String(route?.source ?? 'DeviceMessages') !== 'DeviceMessages') continue;
    try {
      routes.push({ name: route.name, endpointNames: route.endpointNames ?? [], matches: compileRouteCondition(route.condition) });
    } catch (cause) {
      errors.push({ route: route.name, message: cause.message });
    }
  }
  const fallback = routing?.fallbackRoute;
  const endpoints = new Map();
  for (const [type, list] of Object.entries(routing?.endpoints ?? {})) {
    for (const endpoint of Array.isArray(list) ? list : []) {
      if (endpoint?.name) endpoints.set(String(endpoint.name).toLowerCase(), { type, endpoint });
    }
  }
  return {
    routes,
    errors,
    endpoints,
    enrichments: Array.isArray(routing?.enrichments) ? routing.enrichments : [],
    // Without a fallbackRoute definition IoT Hub keeps the fallback enabled and pointed at the built-in endpoint.
    fallbackEnabled: fallback ? fallback.isEnabled !== false : true,
    fallbackEndpoints: fallback?.endpointNames?.length ? fallback.endpointNames : ['events'],
    fallbackMatches: (() => {
      try { return compileRouteCondition(fallback?.condition ?? 'true'); } catch { return () => true; }
    })(),
  };
}

export function selectEndpoints(compiled, message, twin, hubName) {
  const ctx = routeContext(message, twin, hubName);
  const selected = new Map();
  for (const route of compiled.routes) {
    if (!route.matches(ctx)) continue;
    for (const name of route.endpointNames) {
      if (!selected.has(String(name).toLowerCase())) selected.set(String(name).toLowerCase(), { endpointName: name, route: route.name });
    }
  }
  if (selected.size === 0 && compiled.fallbackEnabled && compiled.fallbackMatches(ctx)) {
    for (const name of compiled.fallbackEndpoints) selected.set(String(name).toLowerCase(), { endpointName: name, route: '$fallback' });
  }
  return [...selected.values()];
}

export function enrichProperties(compiled, endpointName, message, twin, hubName) {
  const properties = { ...message.properties };
  const ctx = routeContext(message, twin, hubName);
  for (const enrichment of compiled.enrichments) {
    const names = (enrichment.endpointNames ?? []).map(name => String(name).toLowerCase());
    if (!enrichment.key || !names.includes(String(endpointName).toLowerCase())) continue;
    const value = String(enrichment.value ?? '');
    if (value.startsWith('$')) {
      const [head, ...path] = value.split('.');
      const resolved = walk(ctx.resolve(head), path);
      if (resolved !== undefined) properties[enrichment.key] = typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    } else {
      properties[enrichment.key] = value;
    }
  }
  return properties;
}
