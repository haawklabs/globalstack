import { XMLParser } from 'fast-xml-parser';
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from 'jose';
import { outboundFetch } from './outbound-policy.mjs';
import { estimatePromptTokens, promptMessages } from './apim-ai-gateway.mjs';

// Inbound policy subset for the local API Management gateway. Anything outside it is rejected
// when the policy is saved, so a policy can never be partly ignored at request time.
const tokenLimit = new Set(['llm-token-limit', 'azure-openai-token-limit']);
const tokenMetric = new Set(['llm-emit-token-metric', 'azure-openai-emit-token-metric']);
const cacheLookup = new Set(['llm-semantic-cache-lookup', 'azure-openai-semantic-cache-lookup']);
const cacheStore = new Set(['llm-semantic-cache-store', 'azure-openai-semantic-cache-store']);
const supportedInbound = new Set(['base', 'validate-jwt', 'rate-limit-by-key', 'set-header', 'validate-content', 'set-backend-service',
  ...tokenLimit, ...tokenMetric, ...cacheLookup, 'llm-content-safety', 'choose', 'set-variable', 'return-response', 'authentication-managed-identity',
  'rewrite-uri', 'set-body', 'cors', 'rate-limit', 'set-query-parameter']);
const supportedOutbound = new Set(['base', ...cacheStore, 'set-header', 'choose']);
// Compiled kinds that need the buffered request body or the backend response.
export const aiPolicyKinds = new Set(['llm-token-limit', 'llm-emit-token-metric', 'llm-semantic-cache-lookup', 'llm-content-safety', 'llm-semantic-cache-store',
  'choose', 'set-variable', 'return-response', 'authentication-managed-identity', 'rewrite-uri', 'set-body']);
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', preserveOrder: true, allowBooleanAttributes: true, trimValues: true, parseTagValue: false });

export class PolicyError extends Error {
  // azure: the message is Azure's own text for this element and is reported in Azure's detailed error shape.
  constructor(message, element, { azure = false, last = false, within } = {}) { super(message); Object.assign(this, { element, azure, last, within }); }
}

// Azure's management error for a policy element it does not know (captured 2026-11-18).
const azurePolicyCatalog = new Set([...supportedInbound, ...supportedOutbound, 'policies', 'inbound', 'backend', 'outbound', 'on-error', 'forward-request', 'choose', 'when',
  'otherwise', 'return-response', 'set-variable', 'rate-limit', 'quota', 'quota-by-key', 'ip-filter', 'cors', 'check-header', 'validate-azure-ad-token',
  'authentication-managed-identity', 'rewrite-uri', 'set-query-parameter', 'set-method', 'set-body', 'send-request', 'log-to-eventhub', 'mock-response',
  'cache-lookup', 'cache-store', 'json-to-xml', 'xml-to-json', 'find-and-replace', 'retry', 'limit-concurrency', 'trace', 'emit-metric',
  'validate-parameters', 'validate-headers', 'validate-status-code', 'include-fragment', 'proxy', 'wait', 'set-status']);
export function policyValidationError(xml, error) {
  const element = error.element;
  const unknown = element && !azurePolicyCatalog.has(element);
  if (!unknown && !error.azure) return { code: 'ValidationError', message: error.message };
  // Captured positions: a repeated section is reported at its last occurrence, a repeated <base /> at the first one inside its section.
  const text = String(xml), from = error.within ? text.lastIndexOf(`<${error.within}`) : 0;
  const matches = [...text.matchAll(new RegExp(`<${element.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s/>]`, 'g'))].filter(match => match.index >= from);
  const index = (error.last ? matches.at(-1) : matches[0])?.index ?? -1;
  const before = text.slice(0, index + 1), line = before.split('\n').length, column = index + 2 - (before.lastIndexOf('\n') + 1);
  return { code: 'ValidationError', message: 'One or more fields contain incorrect values:', details: [{ code: 'ValidationError', target: element,
    message: `Error in element '${element}' on line ${line}, column ${column}: ${unknown ? 'There is no policy matching element name' : error.message}` }] };
}

function children(node) {
  const name = Object.keys(node).find(key => key !== ':@');
  return { name, attributes: node[':@'] ?? {}, nodes: node[name] ?? [] };
}
const elements = nodes => nodes.filter(node => !Object.hasOwn(node, '#text')).map(children);
const textOf = nodes => nodes.filter(node => Object.hasOwn(node, '#text')).map(node => String(node['#text'])).join('');
const integer = (value, label) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new PolicyError(`'${label}' must be a positive integer.`);
  return number;
};
const bool = (value, label, fallback) => {
  if (value === undefined) {
    if (fallback === undefined) throw new PolicyError(`'${label}' is required.`);
    return fallback;
  }
  if (!['true', 'false'].includes(String(value).toLowerCase())) throw new PolicyError(`'${label}' must be true or false.`);
  return String(value).toLowerCase() === 'true';
};

const jwtClaim = (raw, claim, fallback) => {
  try {
    const value = decodeJwt(String(raw ?? '').replace(/^Bearer\s+/i, ''))[claim];
    return value === undefined ? fallback : String(value);
  } catch { return fallback; }
};

const contextFields = {
  'context.Request.IpAddress': request => request.ip, 'context.Subscription.Id': request => request.subscriptionId ?? '',
  'context.Subscription?.Id': request => request.subscriptionId ?? '', 'context.Api.Id': request => request.apiId ?? '',
  'context.Subscription.Name': request => request.subscriptionName ?? '', 'context.Subscription?.Name': request => request.subscriptionName ?? '',
  'context.Api.Name': request => request.apiId ?? '', 'context.Operation.Id': request => request.operationId ?? '',
  'context.Product.Id': request => request.productId ?? '', 'context.Product?.Id': request => request.productId ?? '',
  'context.Product.Name': request => request.productName ?? '', 'context.Product?.Name': request => request.productName ?? '',
  'context.User.Id': request => request.userId ?? '', 'context.User?.Id': request => request.userId ?? '',
  'context.Deployment.Region': request => request.region ?? 'local',
};

// Supports the expression forms used by the scenarios; other expressions are rejected on save.
function compileKey(expression = '') {
  if (!expression.startsWith('@(')) return () => expression;
  const compact = expression.replaceAll('&quot;', '"').replace(/\s+/g, '');
  const claim = /^@\(context\.Request\.Headers\.GetValueOrDefault\("([^"]+)","([^"]*)"\)\.AsJwt\(\)\?\.Claims\.GetValueOrDefault\("([^"]+)","([^"]*)"\)\)$/.exec(compact);
  if (claim) return request => jwtClaim(request.headers[claim[1].toLowerCase()] ?? claim[2], claim[3], claim[4]);
  const header = /^@\(context\.Request\.Headers\.GetValueOrDefault\("([^"]+)","([^"]*)"\)\)$/.exec(compact);
  if (header) return request => String(request.headers[header[1].toLowerCase()] ?? header[2]);
  const variable = /^@\(\(string\)context\.Variables\["([^"]+)"\]\)$/.exec(compact) ?? /^@\(context\.Variables\.GetValueOrDefault<string>\("([^"]+)"(?:,"[^"]*")?\)\)$/.exec(compact);
  const bodyField = /^@\(\(string\)context\.Request\.Body\.As<JObject>\(preserveContent:true\)\["([^"]+)"\]\)$/.exec(compact);
  if (bodyField) return request => { const value = request.json?.[bodyField[1]]; return value === undefined || value === null ? '' : String(value); };
  if (compact === '@(context.RequestId.ToString())') return request => request.correlationId ?? '';
  if (variable?.[1] === 'jwt-subject') return request => request.jwtSubject ?? '';
  if (variable) return request => String(request.variables?.[variable[1]] ?? '');
  const field = /^@\((.+)\)$/.exec(compact)?.[1];
  if (contextFields[field]) return contextFields[field];
  throw new PolicyError(`The policy expression '${expression}' is not supported by the local gateway.`);
}

// Conditions used by choose and retry: equality with a literal, membership in a literal list, and response status tests.
export function compileCondition(expression = '') {
  const compact = String(expression).replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replace(/\s+/g, '');
  const status = /^@\((context\.Response\.StatusCode(?:==|>=|!=)\d+(?:\|\|context\.Response\.StatusCode(?:==|>=|!=)\d+)*)\)$/.exec(compact);
  if (status) {
    const tests = status[1].split('||').map(part => {
      const [, op, value] = /(==|>=|!=)(\d+)$/.exec(part);
      return code => op === '==' ? code === Number(value) : op === '>=' ? code >= Number(value) : code !== Number(value);
    });
    return { response: true, test: request => tests.some(test => test(request.responseStatus)) };
  }
  const equality = /^@\((.+)(==|!=)"([^"]*)"\)$/.exec(compact);
  if (equality) { const key = compileKey(`@(${equality[1]})`); return { test: request => (key(request) === equality[3]) === (equality[2] === '==') }; }
  const member = /^@\((!?)new\[\]\{((?:"[^"]*",?)*)\}\.Contains\((.+)\)\)$/.exec(compact);
  if (member) {
    const values = [...member[2].matchAll(/"([^"]*)"/g)].map(match => match[1]), key = compileKey(`@(${member[3]})`);
    return { test: request => values.includes(key(request)) !== (member[1] === '!') };
  }
  throw new PolicyError(`The policy condition '${expression}' is not supported by the local gateway.`);
}

function compileReturnResponse(element) {
  const response = { status: 200, headers: {}, raw: Buffer.alloc(0) };
  for (const child of elements(element.nodes)) {
    if (child.name === 'set-status') response.status = integer(child.attributes.code, 'code');
    else if (child.name === 'set-header') response.headers[String(child.attributes.name).toLowerCase()] = elements(child.nodes).filter(item => item.name === 'value').map(item => textOf(item.nodes)).join(',');
    else if (child.name === 'set-body') response.raw = Buffer.from(textOf(child.nodes));
    else throw new PolicyError(`return-response child '${child.name}' is not supported by the local gateway.`);
  }
  return { kind: 'return-response', response };
}

// set-body is supported for the one rewrite the scenarios use: replacing top-level JSON fields with literals.
function compileSetBody(element) {
  const text = textOf(element.nodes).replaceAll('&quot;', '"');
  const fields = [...text.matchAll(/body\["([^"]+)"\]\s*=\s*"([^"]*)"/g)];
  if (!/^@\{/.test(text.trim()) || !fields.length) throw new PolicyError('set-body is supported locally only for top-level JSON field assignments.');
  return { kind: 'set-body', fields: Object.fromEntries(fields.map(match => [match[1], match[2]])) };
}

// Validation messages, defaults and matching rules follow a live gateway probe (2026-12-08,
// fixtures/azure-scenario-captures/apim-cors-policy.json), which differs from the reference in places.
const corsError = message => new PolicyError(message, 'cors', { azure: true });
const corsLocal = message => new PolicyError(`${message} is not supported in the cors policy by the local gateway.`);
function corsOrigin(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (value.includes('*') || !url.host || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) return null;
  return url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin;
}
function corsFlag(attributes, name, fallback) {
  const value = attributes[name];
  if (value === undefined) return fallback;
  if (String(value).startsWith('@')) throw corsLocal(`A policy expression in '${name}'`);
  if (value !== 'true' && value !== 'false') throw corsError(`The '${name}' attribute is invalid - The value '${value}' is not within allowed values range.`);
  return value === 'true';
}
function corsUndeclared(attributes, declared) {
  const extra = Object.keys(attributes).find(name => !declared.includes(name));
  if (extra) throw corsError(`The '${extra}' attribute is not declared.`);
}
function compileCors(element) {
  corsUndeclared(element.attributes, ['allow-credentials', 'terminate-unmatched-request']);
  const policy = { kind: 'cors', credentials: corsFlag(element.attributes, 'allow-credentials', false),
    terminate: corsFlag(element.attributes, 'terminate-unmatched-request', true), origins: undefined, methods: [], headers: [], expose: [], maxAge: 0 };
  const sections = { 'allowed-origins': 'origin', 'allowed-methods': 'method', 'allowed-headers': 'header', 'expose-headers': 'header' }, seen = new Set();
  for (const child of elements(element.nodes)) {
    const item = sections[child.name];
    if (!item) throw corsError(`The element 'cors' has invalid child element '${child.name}'.`);
    if (seen.has(child.name)) throw corsLocal(`A repeated '${child.name}' element`);
    seen.add(child.name);
    const entries = elements(child.nodes);
    const stray = entries.find(entry => entry.name !== item);
    if (stray) throw corsError(`The element '${child.name}' has invalid child element '${stray.name}'.`);
    if (!entries.length) throw corsError(`The element '${child.name}' has incomplete content. List of possible elements expected: '${item}'.`);
    const values = entries.map(entry => textOf(entry.nodes).trim());
    if (values.some(value => value.startsWith('@'))) throw corsLocal(`A policy expression in '${item}'`);
    corsUndeclared(child.attributes, child.name === 'allowed-methods' ? ['preflight-result-max-age'] : []);
    if (child.name === 'allowed-origins') {
      if (values.includes('*')) {
        if (values.length > 1) throw corsError("Unbounded list of origins ('*') cannot be used together with any other origin.");
        if (policy.credentials) throw corsError("Unbounded list of origins ('*') cannot be used on a resource that supports credentials.");
        policy.origins = null;
      } else {
        policy.origins = values.map(corsOrigin);
        if (policy.origins.includes(null)) throw corsError('Origin must be a valid URL consisting of scheme, host, and port only');
      }
    } else if (child.name === 'allowed-methods') {
      if (values.includes('*') && values.length > 1) throw corsError("Any method option ('*') cannot be used together with any other method.");
      policy.methods = values;
      const age = child.attributes['preflight-result-max-age'];
      if (String(age ?? '').startsWith('@')) throw corsLocal("A policy expression in 'preflight-result-max-age'");
      if (age !== undefined && !/^\d+$/.test(age)) throw corsError(`The 'preflight-result-max-age' attribute is invalid - The value '${age}' is not within allowed values range.`);
      policy.maxAge = Number(age ?? 0);
    } else if (child.name === 'allowed-headers') {
      if (values.includes('*') && values.length > 1) throw corsLocal("The '*' header together with other headers");
      policy.headers = values.map(value => value.toLowerCase());
    } else {
      // Azure expands '*' here to the names of the headers present on each response.
      if (values.includes('*')) throw corsLocal("The '*' value in 'expose-headers'");
      policy.expose = values;
    }
  }
  if (policy.origins === undefined) throw corsError("The element 'cors' has incomplete content. List of possible elements expected: 'allowed-origins'.");
  return policy;
}

// Decides a cross-origin request against the in-scope cors policies, in order. Returns { response } when the
// gateway answers by itself (preflight result, or an empty 200 for an unmatched request), { headers, vary } to
// add to whatever response follows, or null. A policy with terminate-unmatched-request="false" defers to the next one.
export function evaluateCors(policies, { method, headers }) {
  const origin = headers.origin;
  if (origin === undefined || !policies.length) return null;
  const normalized = corsOrigin(String(origin));
  const allows = policy => policy.origins === null || normalized !== null && policy.origins.includes(normalized);
  const shared = policy => ({ 'access-control-allow-origin': policy.origins === null ? '*' : String(origin),
    ...(policy.credentials ? { 'access-control-allow-credentials': 'true' } : {}) });
  const vary = policy => policy.origins?.length > 1;
  const requested = headers['access-control-request-method'];
  if (method === 'OPTIONS' && requested !== undefined) {
    const names = String(headers['access-control-request-headers'] ?? '').split(',').map(name => name.trim()).filter(Boolean);
    for (const policy of policies) {
      if (allows(policy) && (policy.methods[0] === '*' || policy.methods.includes(requested))
        && (policy.headers[0] === '*' || names.every(name => policy.headers.includes(name.toLowerCase())))) {
        return { response: { status: 200, headers: { ...shared(policy), 'access-control-allow-methods': requested,
          ...(names.length ? { 'access-control-allow-headers': names.join(',') } : {}),
          ...(policy.maxAge ? { 'access-control-max-age': String(policy.maxAge) } : {}), ...(vary(policy) ? { vary: 'Origin' } : {}) } } };
      }
      if (policy.terminate) return { response: { status: 200, headers: {} } };
    }
  }
  for (const policy of policies) {
    if (allows(policy)) return { headers: { ...shared(policy), ...(policy.expose.length ? { 'access-control-expose-headers': policy.expose.join(',') } : {}) }, vary: vary(policy) };
    if (policy.terminate) return { response: { status: 200, headers: {} } };
  }
  return null;
}

// rate-limit, set-query-parameter and on-error follow a live gateway probe (2026-12-08,
// fixtures/azure-scenario-captures/apim-rate-limit-policy.json).
const azureError = (element, message) => new PolicyError(message, element, { azure: true });
const int32 = (element, name, value) => {
  if (!/^[+-]?\d+$/.test(value) || Math.abs(Number(value)) > 2147483647) {
    throw azureError(element, `The '${name}' attribute is invalid - The value '${value}' is invalid according to its datatype 'http://www.w3.org/2001/XMLSchema:int' - The string '${value}' is not a valid Int32 value.`);
  }
  return Number(value);
};
function undeclared(element, declared) {
  const extra = Object.keys(element.attributes).find(name => !declared.includes(name));
  if (extra) throw azureError(element.name, `The '${extra}' attribute is not declared.`);
}

const rateLimitNames = ['retry-after-header-name', 'retry-after-variable-name', 'remaining-calls-header-name', 'remaining-calls-variable-name', 'total-calls-header-name'];
function compileRateLimit(element) {
  const a = element.attributes;
  undeclared(element, ['id', 'calls', 'renewal-period', ...rateLimitNames]);
  const calls = a.calls === undefined ? undefined : int32('rate-limit', 'calls', a.calls);
  const period = a['renewal-period'] === undefined ? undefined : int32('rate-limit', 'renewal-period', a['renewal-period']);
  const child = elements(element.nodes)[0];
  if (child && !['api', 'operation'].includes(child.name)) {
    throw azureError('rate-limit', `The element 'rate-limit' has invalid child element '${child.name}'. List of possible elements expected: 'api, operation'.`);
  }
  if (calls < 0) throw azureError('rate-limit', 'calls must be a positive integer value.');
  if (!(period >= 1 && period <= 300)) throw azureError('rate-limit', "'renewal-period' should be equals to or greater than 1 and equals to or less than 300.");
  // Azure saves both of these shapes; the local gateway does not model them.
  if (child) throw new PolicyError(`The rate-limit child element '${child.name}' is not supported by the local gateway.`);
  if (!calls) throw new PolicyError("rate-limit without a 'calls' value of at least 1 is not supported by the local gateway.");
  const empty = rateLimitNames.find(name => a[name] === '');
  if (empty) throw new PolicyError(`An empty '${empty}' in rate-limit is not supported by the local gateway.`);
  return { kind: 'rate-limit', calls, period, retryAfterHeader: a['retry-after-header-name'] ?? 'Retry-After', retryAfterVariable: a['retry-after-variable-name'],
    remainingHeader: a['remaining-calls-header-name'], remainingVariable: a['remaining-calls-variable-name'], totalHeader: a['total-calls-header-name'] };
}

const existsActions = ['override', 'skip', 'append', 'delete'];
function compileSetQueryParameter(element) {
  const a = element.attributes, fail = message => azureError('set-query-parameter', message);
  undeclared(element, ['id', 'name', 'exists-action']);
  if (a.name === undefined) throw fail("The required attribute 'name' is missing.");
  const action = a['exists-action'] ?? 'override';
  for (const attribute of ['name', 'exists-action']) {
    if (String(a[attribute] ?? '').startsWith('@')) throw new PolicyError(`A policy expression in the set-query-parameter '${attribute}' attribute is not supported by the local gateway.`);
  }
  if (!existsActions.includes(action)) throw fail(`The 'exists-action' attribute is invalid - The value '${action}' is not within allowed values range.`);
  const items = elements(element.nodes), stray = items.find(item => item.name !== 'value');
  if (stray) throw fail(`The element 'set-query-parameter' has invalid child element '${stray.name}'. List of possible elements expected: 'value'.`);
  if (a.name === '') throw fail('The name field is required.');
  if (action === 'delete' && items.length) throw fail('parameter marked for deletion cannot have value(s) specified.');
  if (action !== 'delete' && !items.length) throw fail('parameter must have at least one value specified.');
  return { kind: 'set-query-parameter', name: a.name, action, values: items.map(item => compileKey(textOf(item.nodes))) };
}

// Rewrites the raw query the way the gateway does (captured): names compare exactly, with no case folding or
// percent-decoding, values are inserted unencoded, and every repeated parameter is regrouped at its first position,
// even when the policy leaves its own parameter alone.
export function setQueryParameter(search, policy, values) {
  const groups = new Map();
  for (const part of String(search).replace(/^\?/, '').split('&').filter(Boolean)) {
    const name = part.split('=')[0];
    groups.set(name, [...(groups.get(name) ?? []), part]);
  }
  const existing = groups.get(policy.name), added = values.map(value => `${policy.name}=${value}`);
  if (policy.action === 'delete') groups.delete(policy.name);
  else if (!existing || policy.action === 'override') groups.set(policy.name, added);
  else if (policy.action === 'append') groups.set(policy.name, [...existing, ...added]);
  return [...groups.values()].flat().join('&');
}

function compileOnError(nodes) {
  const policies = [];
  for (const element of elements(nodes)) {
    if (element.name === 'base') {
      if (policies.some(policy => policy.kind === 'base')) throw new PolicyError('Only one policy statement of this type is allowed per section', 'base', { azure: true, within: 'on-error' });
      policies.push({ kind: 'base' });
    } else if (element.name === 'set-header') {
      const { name, 'exists-action': action = 'override' } = element.attributes, values = elements(element.nodes).filter(item => item.name === 'value');
      if (name === undefined) throw azureError('set-header', "The required attribute 'name' is missing.");
      if (action !== 'delete' && !values.length) throw azureError('set-header', 'header must have at least one value specified.');
      if (!name || name.startsWith('@') || !existsActions.includes(action) || action === 'delete' && values.length) {
        throw new PolicyError('On-error set-header is supported locally only with a literal name, a literal exists-action and no values on delete.');
      }
      policies.push({ kind: 'set-header', name, action, values: values.map(item => compileKey(textOf(item.nodes))) });
    }
    else if (['rate-limit', 'rewrite-uri'].includes(element.name)) throw azureError(element.name, 'Policy is not allowed in this section');
    else throw new PolicyError(`The policy '${element.name}' is not supported in the on-error section locally.`, azurePolicyCatalog.has(element.name) ? undefined : element.name);
  }
  return policies;
}

// Applies the in-scope on-error set-header policies to the headers (lowercase names) of an error the gateway raises.
// A null value removes the header.
export function applyOnError(policies, request, headers = {}) {
  const result = { ...headers };
  for (const policy of policies) {
    const name = policy.name.toLowerCase(), present = result[name] !== undefined && result[name] !== null;
    if (policy.action === 'delete') { result[name] = null; continue; }
    if (policy.action === 'skip' && present) continue;
    const value = policy.values.map(item => item(request)).join(',');
    result[name] = policy.action === 'append' && present ? `${result[name]},${value}` : value;
  }
  return result;
}

function compileInbound(nodes, nested = false) {
  const inbound = [];
  for (const element of elements(nodes)) {
    if (!supportedInbound.has(element.name)) throw new PolicyError(`The policy '${element.name}' is not supported by the local gateway.`, element.name);
    if (element.name === 'cors') {
      if (nested) throw new PolicyError('The cors policy is supported by the local gateway only as a direct child of inbound.');
      if (inbound.some(policy => policy.kind === 'cors')) throw corsError('Only one policy statement of this type is allowed per section');
      inbound.push(compileCors(element));
      continue;
    }
    if (element.name === 'rate-limit') inbound.push(compileRateLimit(element));
    else if (element.name === 'set-query-parameter') inbound.push(compileSetQueryParameter(element));
    else if (element.name === 'base') inbound.push({ kind: 'base' });
    else if (element.name === 'validate-jwt') inbound.push(compileJwt(element));
    else if (element.name === 'rate-limit-by-key') inbound.push({ kind: 'rate-limit-by-key', calls: integer(element.attributes.calls, 'calls'),
      period: integer(element.attributes['renewal-period'], 'renewal-period'), key: compileKey(element.attributes['counter-key']) });
    else if (element.name === 'set-header') inbound.push({ kind: 'set-header', name: element.attributes.name,
      action: element.attributes['exists-action'] ?? 'override', values: elements(element.nodes).filter(item => item.name === 'value').map(item => textOf(item.nodes)) });
    else if (element.name === 'validate-content') inbound.push({ kind: 'validate-content', maxSize: integer(element.attributes['max-size'], 'max-size'),
      action: element.attributes['size-exceeded-action'] ?? 'prevent' });
    else if (element.name === 'set-backend-service') {
      const { 'base-url': baseUrl, 'backend-id': backendId } = element.attributes;
      if (!baseUrl === !backendId) throw new PolicyError("set-backend-service requires exactly one of 'base-url' or 'backend-id'.");
      const dynamic = backendId?.startsWith('@');
      inbound.push({ kind: 'set-backend-service', baseUrl, backendId: dynamic ? undefined : backendId, backendKey: dynamic ? compileKey(backendId) : undefined });
    }
    else if (tokenLimit.has(element.name)) inbound.push(compileTokenLimit(element));
    else if (tokenMetric.has(element.name)) inbound.push(compileTokenMetric(element));
    else if (cacheLookup.has(element.name)) inbound.push(compileCacheLookup(element));
    else if (element.name === 'llm-content-safety') inbound.push(compileContentSafety(element));
    else if (element.name === 'choose') {
      const branches = [];
      let otherwise = [];
      for (const child of elements(element.nodes)) {
        if (child.name === 'when') branches.push({ test: compileCondition(child.attributes.condition).test, policies: compileInbound(child.nodes, true) });
        else if (child.name === 'otherwise') otherwise = compileInbound(child.nodes, true);
        else throw new PolicyError(`choose child '${child.name}' is not supported.`);
      }
      inbound.push({ kind: 'choose', branches, otherwise });
    }
    else if (element.name === 'set-variable') {
      if (!element.attributes.name) throw new PolicyError("set-variable requires 'name'.");
      inbound.push({ kind: 'set-variable', name: element.attributes.name, value: compileKey(element.attributes.value ?? '') });
    }
    else if (element.name === 'return-response') inbound.push(compileReturnResponse(element));
    else if (element.name === 'authentication-managed-identity') {
      if (!element.attributes.resource) throw new PolicyError("authentication-managed-identity requires 'resource'.");
      inbound.push({ kind: 'authentication-managed-identity', resource: element.attributes.resource, clientId: element.attributes['client-id'] });
    }
    else if (element.name === 'rewrite-uri') {
      if (!element.attributes.template?.startsWith('/')) throw new PolicyError("rewrite-uri requires a 'template' starting with /.");
      inbound.push({ kind: 'rewrite-uri', template: element.attributes.template });
    }
    else if (element.name === 'set-body') inbound.push(compileSetBody(element));
  }
  return inbound;
}

function compileOutbound(nodes) {
  const outbound = [];
  for (const element of elements(nodes)) {
    if (element.name === 'cors') throw corsError('Policy is not allowed in this section');
    if (element.name === 'rate-limit') throw azureError('rate-limit', 'Policy is not allowed in this section');
    if (!supportedOutbound.has(element.name)) {
      throw new PolicyError(`The policy '${element.name}' is not supported in the outbound section locally.`, azurePolicyCatalog.has(element.name) ? undefined : element.name);
    }
    if (element.name === 'base') outbound.push({ kind: 'base' });
    else if (element.name === 'set-header') {
      const values = elements(element.nodes).filter(item => item.name === 'value');
      if (!element.attributes.name || !values.length || (element.attributes['exists-action'] ?? 'override') !== 'override') {
        throw new PolicyError('Outbound set-header is supported locally only with a name, override and at least one value.');
      }
      outbound.push({ kind: 'set-header', name: element.attributes.name, values: values.map(item => compileKey(textOf(item.nodes))) });
    }
    else if (element.name === 'choose') {
      // Supported only as a response-status test around a cache store.
      const branches = elements(element.nodes), when = branches[0];
      const condition = when?.name === 'when' ? compileCondition(when.attributes.condition) : null;
      const inner = when ? compileOutbound(when.nodes) : [];
      if (branches.length !== 1 || !condition?.response || inner.length !== 1 || inner[0].kind !== 'llm-semantic-cache-store') {
        throw new PolicyError('Outbound choose is supported locally only as a response-status test around llm-semantic-cache-store.');
      }
      outbound.push({ ...inner[0], when: condition.test });
    }
    else outbound.push({ kind: 'llm-semantic-cache-store', duration: integer(element.attributes.duration, 'duration'),
      cacheResponse: bool(element.attributes['cache-response'], 'cache-response', false) });
  }
  return outbound;
}

function compileBackend(nodes) {
  const backend = [];
  for (const element of elements(nodes)) {
    if (element.name === 'base') backend.push({ kind: 'base' });
    else if (element.name === 'forward-request') continue;
    else if (element.name === 'retry') {
      if (elements(element.nodes).some(item => item.name !== 'forward-request')) throw new PolicyError('retry is supported locally only around forward-request.');
      backend.push({ kind: 'retry', test: compileCondition(element.attributes.condition).test, count: integer(element.attributes.count, 'count') });
    }
    else throw new PolicyError(`The policy '${element.name}' is not supported in the backend section locally.`);
  }
  return backend;
}

function compileJwt(element) {
  const config = { header: element.attributes['header-name'] ?? 'Authorization', status: Number(element.attributes['failed-validation-httpcode'] ?? 401),
    message: element.attributes['failed-validation-error-message'] ?? 'Unauthorized. Access token is missing or invalid.',
    requireScheme: element.attributes['require-scheme'], audiences: [], issuers: [], claims: [], openIdUrl: null };
  for (const child of elements(element.nodes)) {
    if (child.name === 'openid-config') config.openIdUrl = child.attributes.url;
    else if (child.name === 'audiences') config.audiences = elements(child.nodes).map(item => textOf(item.nodes));
    else if (child.name === 'issuers') config.issuers = elements(child.nodes).map(item => textOf(item.nodes));
    else if (child.name === 'required-claims') config.claims = elements(child.nodes).map(claim => ({ name: claim.attributes.name,
      match: claim.attributes.match ?? 'all', values: elements(claim.nodes).map(item => textOf(item.nodes)) }));
    else throw new PolicyError(`validate-jwt child '${child.name}' is not supported by the local gateway.`);
  }
  if (!config.openIdUrl || !/^https:\/\//.test(config.openIdUrl)) throw new PolicyError('validate-jwt requires an https openid-config url.');
  return { kind: 'validate-jwt', ...config };
}

const quotaPeriods = ['Hourly', 'Daily', 'Weekly', 'Monthly', 'Yearly'];
function compileTokenLimit(element) {
  const a = element.attributes;
  if (!a['counter-key']) throw new PolicyError(`'counter-key' is required in ${element.name}.`);
  const tpm = a['tokens-per-minute'] === undefined ? null : integer(a['tokens-per-minute'], 'tokens-per-minute');
  const quota = a['token-quota'] === undefined ? null : integer(a['token-quota'], 'token-quota');
  const period = a['token-quota-period'];
  if (quota !== null && !quotaPeriods.includes(period)) throw new PolicyError(`'token-quota-period' must be one of ${quotaPeriods.join(', ')}.`);
  if (quota === null && period !== undefined) throw new PolicyError("'token-quota-period' requires 'token-quota'.");
  if (tpm === null && quota === null) throw new PolicyError(`${element.name} requires 'tokens-per-minute' or 'token-quota'.`);
  return { kind: 'llm-token-limit', key: compileKey(a['counter-key']), tpm, quota, period, estimate: bool(a['estimate-prompt-tokens'], 'estimate-prompt-tokens'),
    retryAfterHeader: a['retry-after-header-name'] ?? 'Retry-After', retryAfterVariable: a['retry-after-variable-name'],
    remainingHeader: a['remaining-tokens-header-name'], remainingVariable: a['remaining-tokens-variable-name'],
    remainingQuotaHeader: a['remaining-quota-tokens-header-name'], remainingQuotaVariable: a['remaining-quota-tokens-variable-name'],
    consumedHeader: a['tokens-consumed-header-name'], consumedVariable: a['tokens-consumed-variable-name'] };
}

const defaultDimensions = new Set(['API ID', 'Operation ID', 'Product ID', 'User ID', 'Subscription ID', 'Location', 'Gateway ID', 'Backend ID']);
function compileTokenMetric(element) {
  const dimensions = elements(element.nodes).map(child => {
    if (child.name !== 'dimension') throw new PolicyError(`${element.name} child '${child.name}' is not supported.`);
    const { name, value } = child.attributes;
    if (!name) throw new PolicyError("A dimension requires 'name'.");
    if (value === undefined && !defaultDimensions.has(name)) throw new PolicyError(`Dimension '${name}' requires 'value'.`);
    return { name, value: value === undefined ? null : compileKey(value) };
  });
  if (!dimensions.length) throw new PolicyError(`${element.name} requires at least one dimension.`);
  if (dimensions.filter(item => !defaultDimensions.has(item.name)).length > 5) throw new PolicyError(`${element.name} allows at most 5 custom dimensions.`);
  return { kind: 'llm-emit-token-metric', namespace: element.attributes.namespace ?? 'API Management', dimensions };
}

function compileCacheLookup(element) {
  const a = element.attributes, threshold = Number(a['score-threshold']);
  if (a['score-threshold'] === undefined || !(threshold >= 0 && threshold <= 1)) throw new PolicyError("'score-threshold' must be between 0.0 and 1.0.");
  if (!a['embeddings-backend-id']) throw new PolicyError("'embeddings-backend-id' is required.");
  if (a['embeddings-backend-auth'] !== 'system-assigned') throw new PolicyError("'embeddings-backend-auth' must be set to 'system-assigned'.");
  const varyBy = elements(element.nodes).map(child => {
    if (child.name !== 'vary-by') throw new PolicyError(`${element.name} child '${child.name}' is not supported.`);
    return compileKey(textOf(child.nodes));
  });
  return { kind: 'llm-semantic-cache-lookup', threshold, embeddingsBackendId: a['embeddings-backend-id'],
    ignoreSystem: bool(a['ignore-system-messages'], 'ignore-system-messages', false),
    maxMessages: a['max-message-count'] === undefined ? null : integer(a['max-message-count'], 'max-message-count'), varyBy };
}

const safetyCategories = new Set(['Hate', 'SelfHarm', 'Sexual', 'Violence']);
function compileContentSafety(element) {
  const a = element.attributes;
  if (!a['backend-id']) throw new PolicyError("'backend-id' is required in llm-content-safety.");
  const policy = { kind: 'llm-content-safety', backendId: a['backend-id'], shieldPrompt: bool(a['shield-prompt'], 'shield-prompt', false),
    enforceOnCompletions: bool(a['enforce-on-completions'], 'enforce-on-completions', false), outputType: 'FourSeverityLevels', categories: [], blocklists: [] };
  for (const child of elements(element.nodes)) {
    if (child.name === 'categories') {
      policy.outputType = child.attributes['output-type'] ?? 'FourSeverityLevels';
      if (!['FourSeverityLevels', 'EightSeverityLevels'].includes(policy.outputType)) throw new PolicyError("'output-type' must be FourSeverityLevels or EightSeverityLevels.");
      for (const category of elements(child.nodes)) {
        const threshold = Number(category.attributes.threshold);
        if (category.name !== 'category' || !safetyCategories.has(category.attributes.name)) throw new PolicyError(`Unknown content safety category '${category.attributes.name ?? category.name}'.`);
        if (!Number.isInteger(threshold) || threshold < 0 || threshold > 7) throw new PolicyError("A category 'threshold' must be an integer from 0 to 7.");
        policy.categories.push({ name: category.attributes.name, threshold });
      }
    } else if (child.name === 'blocklists') policy.blocklists = elements(child.nodes).map(item => textOf(item.nodes));
    else throw new PolicyError(`llm-content-safety child '${child.name}' is not supported.`);
  }
  return policy;
}

const countKind = (policies, kind) => policies.reduce((count, policy) => count + (policy.kind === kind ? 1
  : policy.kind === 'choose' ? countKind(policy.otherwise, kind) + policy.branches.reduce((sum, branch) => sum + countKind(branch.policies, kind), 0) : 0), 0);

// scope: 'service', 'product', 'api' or 'operation' when the caller knows where the policy is being saved.
export function compilePolicy(xml, { scope } = {}) {
  let parsed;
  try { parsed = parser.parse(String(xml)); } catch { throw new PolicyError('The policy document is not well-formed XML.'); }
  const root = elements(parsed).find(item => item.name === 'policies');
  if (!root) throw new PolicyError("The policy document must have a 'policies' root element.");
  const compilers = { inbound: compileInbound, outbound: compileOutbound, backend: compileBackend, 'on-error': compileOnError }, compiled = {};
  for (const section of elements(root.nodes)) {
    if (!compilers[section.name]) throw new PolicyError(`Unknown policy section '${section.name}'.`);
    if (compiled[section.name]) throw new PolicyError(`Section '${section.name}' appears multiple times in the same policy document`, section.name, { azure: true, last: true });
    compiled[section.name] = compilers[section.name](section.nodes);
  }
  const { inbound = [], outbound = [], backend = [], 'on-error': onError = [] } = compiled;
  // Captured: a second rate-limit is refused even inside a choose branch, and the policy is refused at the service scope.
  const limits = countKind(inbound, 'rate-limit');
  if (limits > 1) throw azureError('rate-limit', 'Only one policy statement of this type is allowed per section');
  if (limits && scope === 'service') throw azureError('rate-limit', 'Policy is not allowed in the specified scope');
  return { inbound, outbound, backend, onError };
}

// Quota periods start at the UTC timestamp truncated to the unit (Azure documents this);
// weeks are taken to start on Monday, which the documentation does not state.
function quotaWindow(period, time) {
  const date = new Date(time), y = date.getUTCFullYear(), m = date.getUTCMonth(), d = date.getUTCDate();
  if (period === 'Hourly') { const start = Math.floor(time / 3600000) * 3600000; return { start, end: start + 3600000 }; }
  if (period === 'Daily') { const start = Date.UTC(y, m, d); return { start, end: start + 86400000 }; }
  if (period === 'Weekly') { const start = Date.UTC(y, m, d - (date.getUTCDay() + 6) % 7); return { start, end: start + 7 * 86400000 }; }
  if (period === 'Monthly') return { start: Date.UTC(y, m, 1), end: Date.UTC(y, m + 1, 1) };
  return { start: Date.UTC(y, 0, 1), end: Date.UTC(y + 1, 0, 1) };
}
const clock = seconds => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');

export function createPolicyRuntime({ now = Date.now, fetchImpl = outboundFetch, resolveKeys } = {}) {
  const counters = new Map(), keySets = new Map(), tokenCounters = new Map();
  // Captured: each saved rate-limit policy counts on its own, so one subscription has separate counters on two APIs.
  const rateLimits = new WeakMap();
  const keySet = resolveKeys ?? (async url => {
    if (!keySets.has(url)) keySets.set(url, (async () => {
      const outbound = { feature: 'apiManagement', resourceId: 'validate-jwt policy' };
      const metadata = await (await fetchImpl(url, { signal: AbortSignal.timeout(15000), outbound })).json();
      // The key set is fetched by the same function, so the address the metadata names is checked as well.
      return { issuer: metadata.issuer, keys: createRemoteJWKSet(new URL(metadata.jwks_uri), { [customFetch]: (input, init) => fetchImpl(input, { ...init, outbound }) }) };
    })().catch(error => { keySets.delete(url); throw error; }));
    return keySets.get(url);
  });
  // error marks a rejection the gateway raises itself, which is what the on-error section applies to.
  const reject = (status, message, headers = {}) => ({ response: { status, body: { statusCode: status, message }, headers }, error: true });

  async function validateJwt(policy, request) {
    const raw = String(request.headers[policy.header.toLowerCase()] ?? '');
    const match = /^(\S+)\s+(\S+)$/.exec(raw);
    if (!raw || policy.requireScheme && (!match || match[1].toLowerCase() !== policy.requireScheme.toLowerCase())) return reject(policy.status, policy.message);
    const token = match ? match[2] : raw;
    try {
      const { keys } = await keySet(policy.openIdUrl);
      const { payload } = await jwtVerify(token, keys, { audience: policy.audiences.length ? policy.audiences : undefined,
        issuer: policy.issuers.length ? policy.issuers : undefined });
      for (const claim of policy.claims) {
        const actual = [payload[claim.name]].flat().filter(value => value !== undefined).map(String);
        const ok = claim.match === 'any' ? claim.values.some(value => actual.includes(value)) : claim.values.every(value => actual.includes(value));
        if (!ok) return reject(policy.status, policy.message);
      }
      request.jwtSubject = payload.sub;
      return null;
    } catch { return reject(policy.status, policy.message); }
  }

  // Tokens per minute use a token bucket (Azure's v2-tier algorithm); quotas use fixed UTC windows.
  function tokenLimitStep(policy, request, outcome) {
    const id = `${policy.tpm}:${policy.quota}:${policy.period}:${policy.key(request)}`, current = now();
    const entry = tokenCounters.get(id) ?? { tokens: policy.tpm, updatedAt: current, window: null, used: 0 };
    tokenCounters.set(id, entry);
    if (policy.tpm) { entry.tokens = Math.min(policy.tpm, entry.tokens + (current - entry.updatedAt) * policy.tpm / 60000); entry.updatedAt = current; }
    if (policy.quota) {
      const window = quotaWindow(policy.period, current);
      if (entry.window?.start !== window.start) { entry.window = window; entry.used = 0; }
    }
    const streamed = request.json?.stream === true;
    const estimated = policy.estimate || streamed ? estimatePromptTokens(request.json) : 0;
    const variables = request.variables ??= {};
    const headers = {};
    const retry = seconds => {
      headers[policy.retryAfterHeader.toLowerCase()] = String(seconds);
      if (policy.retryAfterVariable) variables[policy.retryAfterVariable] = seconds;
    };
    if (policy.quota && (entry.used >= policy.quota || policy.estimate && entry.used + estimated > policy.quota)) {
      const seconds = Math.max(1, Math.ceil((entry.window.end - current) / 1000));
      retry(seconds);
      if (policy.remainingQuotaHeader) headers[policy.remainingQuotaHeader.toLowerCase()] = '0';
      // Azure documents 403 for an exceeded token quota; the message text is not documented.
      return reject(403, `Out of token quota. Quota will be replenished in ${clock(seconds)}.`, headers);
    }
    if (policy.tpm && (entry.tokens <= 0 || policy.estimate && estimated > entry.tokens)) {
      const needed = Math.max(1, policy.estimate ? Math.min(estimated, policy.tpm) : 1) - entry.tokens;
      const seconds = Math.max(1, Math.ceil(needed * 60 / policy.tpm));
      retry(seconds);
      if (policy.remainingHeader) headers[policy.remainingHeader.toLowerCase()] = '0';
      return reject(429, `Token limit is exceeded. Try again in ${seconds} seconds.`, headers);
    }
    let consumed = null;
    outcome.after.push({
      complete(result) {
        if (result.cacheHit) return;
        consumed = result.usage?.total ?? (streamed || policy.estimate ? estimated + (result.estimatedCompletion ?? 0) : 0);
        if (policy.tpm) entry.tokens -= consumed;
        if (policy.quota) entry.used += consumed;
        if (policy.consumedVariable) variables[policy.consumedVariable] = consumed;
      },
      headers(set) {
        const remaining = Math.max(0, Math.floor(entry.tokens)), remainingQuota = Math.max(0, policy.quota - entry.used);
        if (policy.tpm && policy.remainingHeader) set(policy.remainingHeader, remaining);
        if (policy.quota && policy.remainingQuotaHeader) set(policy.remainingQuotaHeader, remainingQuota);
        if (policy.consumedHeader && consumed !== null) set(policy.consumedHeader, consumed);
        if (policy.remainingVariable) variables[policy.remainingVariable] = remaining;
        if (policy.remainingQuotaVariable) variables[policy.remainingQuotaVariable] = remainingQuota;
      },
    });
    return null;
  }

  function tokenMetricStep(policy, request, outcome) {
    const defaults = { 'API ID': request.apiId, 'Operation ID': request.operationId, 'Product ID': request.productId ?? '', 'User ID': request.userId ?? '',
      'Subscription ID': request.subscriptionId, Location: request.region ?? 'local', 'Gateway ID': 'managed' };
    outcome.after.push({
      complete(result) {
        if (result.cacheHit) return;
        const usage = result.usage ?? (result.streamed ? { prompt: estimatePromptTokens(request.json), completion: result.estimatedCompletion ?? 0 } : null);
        if (!usage) return;
        usage.total ??= usage.prompt + usage.completion;
        const dimensions = Object.fromEntries(policy.dimensions.map(dimension => [dimension.name, String(dimension.value ? dimension.value(request)
          : dimension.name === 'Backend ID' ? result.backendId ?? '' : defaults[dimension.name] ?? '')]));
        request.gateway?.emitTokenMetric({ namespace: policy.namespace, dimensions, usage });
      },
    });
  }

  // Content Safety errors are not documented for this policy; a failed call is treated as a policy
  // error and returns APIM's generic 500, so unchecked prompts never reach the model.
  async function contentSafetyStep(policy, request) {
    const messages = promptMessages(request.json);
    if (!messages?.length) return null;
    const blocked = () => reject(403, 'The request was blocked by the content safety policy.');
    const failed = () => reject(500, 'Internal server error');
    try {
      const text = messages.map(message => message.text).join('\n');
      if (policy.categories.length || policy.blocklists.length) {
        for (let offset = 0; offset < Math.max(text.length, 1); offset += 10000) {
          const result = await request.gateway.callBackend(policy.backendId, { path: '/contentsafety/text:analyze', query: { 'api-version': '2024-09-01' },
            body: { text: text.slice(offset, offset + 10000), categories: policy.categories.map(category => category.name), outputType: policy.outputType,
              ...(policy.blocklists.length ? { blocklistNames: policy.blocklists, haltOnBlocklistHit: false } : {}) } });
          if (result.status !== 200) return failed();
          const severity = name => result.json?.categoriesAnalysis?.find(item => item.category === name)?.severity ?? 0;
          if (policy.categories.some(category => severity(category.name) >= category.threshold) || result.json?.blocklistsMatch?.length) return blocked();
        }
      }
      if (policy.shieldPrompt) {
        const userPrompt = messages.filter(message => message.role === 'user').map(message => message.text).join('\n');
        const documents = messages.filter(message => message.role === 'tool').map(message => message.text);
        const result = await request.gateway.callBackend(policy.backendId, { path: '/contentsafety/text:shieldPrompt', query: { 'api-version': '2024-09-01' },
          body: { userPrompt, documents } });
        if (result.status !== 200) return failed();
        if (result.json?.userPromptAnalysis?.attackDetected || result.json?.documentsAnalysis?.some(item => item.attackDetected)) return blocked();
      }
      return null;
    } catch { return failed(); }
  }

  // Any cache or embeddings failure falls through to the backend, as Azure documents.
  async function cacheLookupStep(policy, request) {
    if (!request.json || request.json.stream === true) return null;
    const messages = promptMessages(request.json, { ignoreSystem: policy.ignoreSystem });
    if (!messages?.length || policy.maxMessages && messages.length > policy.maxMessages) return null;
    const cache = request.gateway?.semanticCache();
    if (!cache) return null;
    try {
      const input = messages.map(message => message.text).join('\n');
      const embed = extra => request.gateway.callBackend(policy.embeddingsBackendId, { query: { 'api-version': '2024-10-21' }, systemAssigned: true, body: { input, ...extra } });
      // The vectors never leave the gateway, so a local embedding model that cannot produce the deployment's native
      // width is asked for a reduced one instead of disabling the cache.
      let embedded = await embed({});
      if (embedded.status === 400) embedded = await embed({ dimensions: 768 });
      const vector = embedded.json?.data?.[0]?.embedding;
      if (embedded.status !== 200 || !Array.isArray(vector)) return null;
      const partition = JSON.stringify(policy.varyBy.map(value => value(request)));
      const hit = cache.lookup(partition, vector, policy.threshold);
      if (hit) return { response: { ...hit.entry.response }, cacheHit: true, score: hit.score };
      request.semanticCache = { cache, partition, vector };
    } catch { /* fall through */ }
    return null;
  }

  // Captured on the Developer tier: a sliding window over the accepted calls of the last renewal period. Rejected
  // calls are not counted, and requests without a valid subscription key share one counter, although the reference
  // says the policy applies only to requests with a key.
  function rateLimitStep(policy, request, outcome) {
    if (!rateLimits.has(policy)) rateLimits.set(policy, new Map());
    const windows = rateLimits.get(policy), id = request.subscriptionId ?? '', current = now();
    const calls = (windows.get(id) ?? []).filter(time => time + policy.period * 1000 > current);
    windows.set(id, calls);
    const variables = request.variables ??= {}, headers = outcome.responseHeaders ??= {};
    if (policy.totalHeader) headers[policy.totalHeader.toLowerCase()] = String(policy.calls);
    if (calls.length >= policy.calls) {
      const seconds = Math.max(1, Math.ceil((calls[calls.length - policy.calls] + policy.period * 1000 - current) / 1000));
      if (policy.retryAfterVariable) variables[policy.retryAfterVariable] = seconds;
      return reject(429, `Rate limit is exceeded. Try again in ${seconds} seconds.`, { [policy.retryAfterHeader.toLowerCase()]: String(seconds) });
    }
    calls.push(current);
    if (policy.remainingVariable) variables[policy.remainingVariable] = policy.calls - calls.length;
    if (policy.remainingHeader) headers[policy.remainingHeader.toLowerCase()] = String(policy.calls - calls.length);
    return null;
  }

  // Runs inbound policies in order. Returns { response } to short-circuit, or { headers, baseUrl, backendId, after } to forward.
  // responseHeaders (the rate-limit call counters) go on whichever response follows, including a short-circuit one.
  return async function runInbound(policies, request) {
    const outcome = { headers: {}, baseUrl: undefined, backendId: undefined, after: [] };
    const rejected = await runList(policies, request, outcome);
    if (outcome.responseHeaders) {
      if (rejected) rejected.response = { ...rejected.response, headers: { ...outcome.responseHeaders, ...rejected.response.headers } };
      else outcome.after.push({ headers(set) { for (const [name, value] of Object.entries(outcome.responseHeaders)) set(name, value); } });
    }
    return rejected ?? outcome;
  };

  async function runList(policies, request, outcome) {
    for (const policy of policies) {
      if (policy.kind === 'choose') {
        const branch = policy.branches.find(item => item.test(request));
        const result = await runList(branch ? branch.policies : policy.otherwise, request, outcome);
        if (result) return result;
        continue;
      }
      if (policy.kind === 'set-variable') { (request.variables ??= {})[policy.name] = policy.value(request); continue; }
      if (policy.kind === 'return-response') return { response: { status: policy.response.status, headers: { ...policy.response.headers }, raw: policy.response.raw } };
      if (policy.kind === 'authentication-managed-identity') { outcome.managedIdentity = { resource: policy.resource, clientId: policy.clientId }; continue; }
      if (policy.kind === 'rewrite-uri') { outcome.rewrite = policy.template; continue; }
      if (policy.kind === 'set-body') { outcome.bodyFields = { ...outcome.bodyFields, ...policy.fields }; continue; }
      if (policy.kind === 'set-query-parameter') {
        if (request.url) request.url.search = setQueryParameter(request.url.search, policy, policy.values.map(value => value(request)));
        continue;
      }
      if (policy.kind === 'rate-limit') { const rejected = rateLimitStep(policy, request, outcome); if (rejected) return rejected; continue; }
      if (policy.kind === 'validate-jwt') { const rejected = await validateJwt(policy, request); if (rejected) return rejected; }
      else if (policy.kind === 'rate-limit-by-key') {
        const key = `${policy.calls}:${policy.period}:${policy.key(request)}`, current = now();
        const window = counters.get(key);
        if (!window || current >= window.resetAt) counters.set(key, { count: 1, resetAt: current + policy.period * 1000 });
        else if (window.count >= policy.calls) {
          const seconds = Math.max(1, Math.ceil((window.resetAt - current) / 1000));
          return reject(429, `Rate limit is exceeded. Try again in ${seconds} seconds.`, { 'retry-after': String(seconds) });
        } else window.count++;
      }
      else if (policy.kind === 'validate-content') {
        if (request.contentLength > policy.maxSize && policy.action === 'prevent') {
          return reject(413, `Request body size ${request.contentLength} exceeds the maximum of ${policy.maxSize} bytes.`);
        }
      }
      else if (policy.kind === 'set-header') {
        if (policy.action === 'delete') outcome.headers[policy.name.toLowerCase()] = null;
        else if (policy.action !== 'skip' || request.headers[policy.name.toLowerCase()] === undefined) outcome.headers[policy.name.toLowerCase()] = policy.values.join(',');
      }
      else if (policy.kind === 'set-backend-service') { outcome.baseUrl = policy.baseUrl; outcome.backendId = policy.backendKey ? policy.backendKey(request) : policy.backendId; }
      else if (policy.kind === 'llm-token-limit') { const rejected = tokenLimitStep(policy, request, outcome); if (rejected) return rejected; }
      else if (policy.kind === 'llm-emit-token-metric') tokenMetricStep(policy, request, outcome);
      else if (policy.kind === 'llm-content-safety') { const rejected = await contentSafetyStep(policy, request); if (rejected) return rejected; }
      else if (policy.kind === 'llm-semantic-cache-lookup') { const hit = await cacheLookupStep(policy, request); if (hit) return hit; }
    }
    return null;
  }
}
