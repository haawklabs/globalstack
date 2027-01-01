import { secretMatcher } from '../../core/src/local-keys.mjs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createHostAllowlist, createOriginAllowlist, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { URL } from 'node:url';
import { backendFailureMessage, backendTarget, endToEndHeaders, forwardBackend } from './backend-proxy.mjs';
import { outboundFetch, outboundRequest } from './outbound-policy.mjs';
import { randomUUID } from 'node:crypto';
import { aiPolicyKinds, applyOnError, compilePolicy, createPolicyRuntime, evaluateCors } from './apim-policy.mjs';
import { BackendRegistry, createStreamAccumulator, estimateTokens, promptMessages, readStream, responseText, SemanticCacheStore, sendUpstream, usageOf } from './apim-ai-gateway.mjs';
import { handleMcp } from './apim-mcp.mjs';
import { apimSubscriptionKeys, parseSubscriptionScope } from './apim-subscriptions.mjs';
import { plainHost, recordOnFinish, sameHost, startHop } from './flow-recorder.mjs';
import { withoutSurrounding, withoutTrailing } from '../../core/src/trim-run.mjs';
import { JsonShapeError, maxVectorScalars, parseBoundedJson } from '../../core/src/json-limits.mjs';

const lastSegment = id => String(id ?? '').split('/').filter(Boolean).at(-1)?.toLowerCase();
const memoryLimit = 10000;

/** How long an operation's URL template may be: the length Azure documents for `urlTemplate`. */
export const urlTemplateLimit = 1000;

/**
 * True when a request path fits an operation's URL template. Both are read part by part: `{name}` is one part that
 * is not empty, `*` is one or more parts of any content, and anything else must be equal. A template longer than
 * `urlTemplateLimit` matches nothing. No regular expression: each template part is compared with a path part at
 * most once per path part.
 */
export function templateMatches(template, path) {
  if (template.length > urlTemplateLimit) return false;
  const given = path.split('/');
  const wanted = template.split('/').map(part => /^\{[^{}]+\}$/.test(part) ? null : part);
  const fits = (part, name) => part === null ? name !== '' : part === name;
  let at = 0, from = 0, star = -1, mark = 0;
  while (from < given.length) {
    if (wanted[at] === '*') { star = at++; mark = from++; }
    else if (at < wanted.length && fits(wanted[at], given[from])) { at++; from++; }
    else if (star >= 0) { at = star + 1; from = ++mark + 1; }
    else return false;
  }
  return at === wanted.length;
}
const remember = (list, item) => { list.push(item); if (list.length > memoryLimit) list.shift(); };

function sendJson(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  // A null header value (an on-error delete) removes the header.
  res.writeHead(status, Object.fromEntries(Object.entries({
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    ...headers,
  }).filter(([, value]) => value !== null)));
  res.end(payload);
}

function sendError(res, status, code, message, headers) {
  sendJson(res, status, {
    error: {
      code,
      message,
    },
  }, headers);
}

// Adds the cors policy's headers to whichever response is written later (backend, policy or gateway error).
function addCorsHeaders(res, cors) {
  const writeHead = res.writeHead.bind(res);
  res.writeHead = (status, headers = {}) => {
    const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => !Object.hasOwn(cors.headers, name.toLowerCase())));
    if (cors.vary) {
      const name = Object.keys(kept).find(key => key.toLowerCase() === 'vary') ?? 'vary';
      const values = String(kept[name] ?? '').split(',').map(value => value.trim()).filter(Boolean);
      if (!values.some(value => value.toLowerCase() === 'origin')) kept[name] = [...values, 'Origin'].join(',');
    }
    return writeHead(status, { ...kept, ...cors.headers });
  };
}

// Captured Azure gateway body for unmatched APIs and operations.
const notFound = { statusCode: 404, message: 'Resource not found' };

function serviceFromHost(host) {
  const hostname = String(host ?? '').split(':')[0].toLowerCase();
  if (!hostname.endsWith('.azure-api.net')) return null;
  return hostname.split('.')[0] ?? null;
}

const gatewayOf = service => `${service.serviceName.toLowerCase()}.azure-api.net`;

function normalizeApiPath(path) {
  return withoutSurrounding(String(path ?? ''), '/');
}

export class ApiManagementRouter {
  // metricsSink(record) receives each llm-emit-token-metric value and llmLogSink(row) each
  // ApiManagementGatewayLlmLog row, so they can be wired to the Application Insights and Log Analytics
  // stores; both are also kept in memory (tokenMetrics, llmLogs) for inspection.
  constructor({ policyRuntime, now = Date.now, metricsSink, llmLogSink, gatewayLogSink, managedIdentityToken, ...options } = {}) {
    this.services = new Map();
    this.proxyOptions = options;
    // Signing keys are fetched outside callUpstream, so the hosts asked for them are not covered. Redirects are followed here to see each host.
    const keyHosts = new Set();
    this.runInbound = policyRuntime ?? createPolicyRuntime({ fetchImpl: async (url, init) => {
      for (let left = 20; ; left -= 1) {
        keyHosts.add(new URL(url).hostname);
        const response = await outboundFetch(url, { ...init, redirect: 'manual' }), next = response.headers.get('location');
        if (init.redirect === 'manual' || ![301, 302, 303, 307, 308].includes(response.status) || !next || !left) return response;
        const target = new URL(next, url);
        if (!/^https?:$/.test(target.protocol)) return response;
        url = target.href;
      }
    } });
    // `since` is when the gateway got the last new URL of an API or a backend.
    options.flow?.coverage.add(source => {
      if (source === 'client') return [...this.services.values()].filter(service => service.registered).map(service => [gatewayOf(service), service.since]);
      const service = this.services.get(serviceFromHost(source));
      if (!service?.registered || gatewayOf(service) !== source) return [];
      const urls = [...service.apis.values()].map(api => api.properties.serviceUrl).concat([...service.backends?.values() ?? []].map(backend => backend.url));
      return urls.filter(url => URL.canParse(url ?? '')).map(url => new URL(url)).filter(url => ![...keyHosts].some(host => sameHost(host, url.hostname))).map(url => [url.host, service.since]);
    });
    this.now = now;
    this.backendRegistry = new BackendRegistry({ now });
    this.semanticCaches = new SemanticCacheStore({ now });
    this.metricsSink = metricsSink;
    this.llmLogSink = llmLogSink;
    // gatewayLogSink(record) receives one record per buffered gateway request, with the backend and policy calls it made.
    this.gatewayLogSink = gatewayLogSink;
    this.managedIdentityToken = managedIdentityToken;
    this.tokenMetrics = [];
    this.llmLogs = [];
  }

  // The service whose gateway a request reached, also when it is refused for its way to write the host.
  calledService(req) {
    const service = this.services.get(serviceFromHost(plainHost(req.headers.host)));
    return service?.registered ? service : null;
  }

  // Sends a call of the gateway to a backend. `resolved` is the local listener that stands for the target, if any.
  async callUpstream(gatewayHost, target, resolved, options) {
    const finish = startHop(this.proxyOptions.flow, { from: gatewayHost, to: target.host, kind: 'gateway-backend', method: options.method, path: target.pathname });
    try {
      const response = await sendUpstream(resolved ?? target, { ...options, outbound: resolved ? null : options.outbound });
      response.once('close', () => finish(response.statusCode));
      return response;
    } catch (error) { finish(error.code === 'BackendTimeout' ? 504 : 502); throw error; }
  }

  // Child resources may arrive before their service (ARM PUT order is not guaranteed), so a placeholder
  // record collects them; the gateway serves the service only once registerService has run.
  service(serviceName) {
    const key = String(serviceName).toLowerCase();
    if (!this.services.has(key)) this.services.set(key, { serviceName: String(serviceName), gatewayUrl: `https://${serviceName}.azure-api.net`, apis: new Map(), registered: false });
    return this.services.get(key);
  }

  // Child resources: backends, caches, loggers, diagnostics (service or API scope), products, product APIs and subscriptions.
  registerChild({ serviceName, typePath, resourceId, properties = {} }) {
    const service = this.service(serviceName), parts = String(typePath).split('/');
    const collection = parts[2] === 'apis' ? parts[4] : parts[2], name = String(parts.at(-1)).toLowerCase();
    if (parts[2] === 'products' && parts[4] === 'apis') {
      const products = service.productApis ??= new Map(), key = parts[3].toLowerCase();
      if (!products.has(key)) products.set(key, new Set());
      products.get(key).add(name);
    }
    else if (collection === 'products') (service.products ??= new Map()).set(name, { productId: parts[3], ...properties });
    else if (collection === 'subscriptions') {
      (service.subscriptions ??= new Map()).set(name, { subscriptionId: parts[3], displayName: properties.displayName, state: properties.state ?? 'submitted',
        scope: parseSubscriptionScope(properties.scope), ownerId: properties.ownerId,
        ...apimSubscriptionKeys(resourceId ?? `${service.serviceName}/subscriptions/${parts[3]}`, properties) });
    }
    else if (collection === 'backends') {
      if (service.backends?.get(name)?.url !== properties.url) service.since = this.proxyOptions.flow?.now();
      (service.backends ??= new Map()).set(name, properties);
    }
    else if (collection === 'caches') {
      (service.caches ??= new Map()).set(name, { ...properties, available: service.caches?.get(name)?.available ?? true });
    }
    else if (collection === 'loggers') (service.loggers ??= new Map()).set(name, properties);
    else if (collection === 'diagnostics') (service.diagnostics ??= new Map()).set(`${parts[2] === 'apis' ? parts[3] : ''}/${name}`, properties);
  }

  unregisterChild({ serviceName, typePath }) {
    const service = this.services.get(String(serviceName).toLowerCase()), parts = String(typePath).split('/');
    if (!service) return;
    const collection = parts[2] === 'apis' ? parts[4] : parts[2], name = String(parts.at(-1)).toLowerCase();
    if (parts[2] === 'products' && parts[4] === 'apis') service.productApis?.get(parts[3].toLowerCase())?.delete(name);
    else if (collection === 'products') { service.products?.delete(name); service.productApis?.delete(name); }
    else if (collection === 'subscriptions') service.subscriptions?.delete(name);
    else if (collection === 'backends') service.backends?.delete(name);
    else if (collection === 'caches') { service.caches?.delete(name); this.semanticCaches.clear(`${service.serviceName.toLowerCase()}/${name}`); }
    else if (collection === 'loggers') service.loggers?.delete(name);
    else if (collection === 'diagnostics') service.diagnostics?.delete(`${parts[2] === 'apis' ? parts[3] : ''}/${name}`);
  }

  // Simulates the external cache (Azure Managed Redis) being unreachable or restored.
  setCacheAvailability({ serviceName, cacheId, available }) {
    const cache = this.service(serviceName).caches?.get(String(cacheId).toLowerCase());
    if (cache) cache.available = Boolean(available);
  }

  // External caches whose resourceId is this Azure Managed Redis cluster follow its reachability.
  setCacheResourceAvailability({ resourceId, available }) {
    const target = String(resourceId).toLowerCase();
    for (const service of this.services.values()) {
      for (const cache of service.caches?.values() ?? []) if (String(cache.resourceId ?? '').toLowerCase().endsWith(target)) cache.available = Boolean(available);
    }
  }

  // Gateway restart: in-flight state (circuit breakers) is lost; token counters and the external cache are not
  // held by the gateway instance. restartCache drops a service's cached entries, as a non-persistent Redis restart does.
  restart() { this.backendRegistry = new BackendRegistry({ now: this.now }); }

  restartCache({ serviceName }) {
    const service = this.services.get(String(serviceName).toLowerCase());
    for (const cacheId of service?.caches?.keys() ?? []) this.semanticCaches.clear(`${service.serviceName.toLowerCase()}/${cacheId}`);
  }

  diagnostic(service, apiId, name) {
    return service.diagnostics?.get(`${apiId}/${name}`) ?? service.diagnostics?.get(`/${name}`);
  }

  // Policy scopes compose service -> product -> API -> operation; each <base /> expands to its parent scope.
  // scope: { productId, operationId } for the request being served.
  scopeChain(service, apiId, { productId, operationId } = {}) {
    return [service.policies?.get(null), productId ? service.productPolicies?.get(String(productId).toLowerCase()) : undefined,
      service.policies?.get(apiId), operationId ? service.operationPolicies?.get(`${apiId}/${operationId}`) : undefined];
  }

  effectiveSection(service, apiId, section, scope) {
    let effective = [];
    for (const compiled of this.scopeChain(service, apiId, scope)) {
      if (!compiled) continue;
      effective = (compiled[section] ?? []).flatMap(policy => policy.kind === 'base' ? effective : [policy]);
    }
    return effective.filter(policy => policy.kind !== 'base');
  }

  effectiveOutbound(service, apiId, scope) { return this.effectiveSection(service, apiId, 'outbound', scope); }

  effectiveBackend(service, apiId, scope) { return this.effectiveSection(service, apiId, 'backend', scope); }

  // Compiles before storing, so an unsupported policy is rejected at save time. apiId null means the service scope;
  // productId and operationId select the product and operation scopes.
  registerPolicy({ serviceName, apiId = null, productId, operationId, xml }) {
    const service = this.service(serviceName);
    const compiled = compilePolicy(xml, { scope: productId ? 'product' : operationId ? 'operation' : apiId === null ? 'service' : 'api' });
    if (productId) (service.productPolicies ??= new Map()).set(String(productId).toLowerCase(), compiled);
    else if (operationId) (service.operationPolicies ??= new Map()).set(`${apiId}/${operationId}`, compiled);
    else (service.policies ??= new Map()).set(apiId, compiled);
  }

  unregisterPolicy({ serviceName, apiId = null, productId, operationId }) {
    const service = this.services.get(String(serviceName).toLowerCase());
    if (productId) service?.productPolicies?.delete(String(productId).toLowerCase());
    else if (operationId) service?.operationPolicies?.delete(`${apiId}/${operationId}`);
    else service?.policies?.delete(apiId);
  }

  effectiveInbound(service, apiId, scope) { return this.effectiveSection(service, apiId, 'inbound', scope); }

  // Returns a function that applies the in-scope on-error policies to the headers of an error the gateway raises.
  // Captured: they run for a missing or invalid subscription key, an unmatched operation, a policy rejection and a
  // backend connection failure, but not for an error status the backend returns or a request that matches no API.
  errorHeaders(service, apiId, scope, request) {
    const policies = this.effectiveSection(service, apiId, 'onError', scope);
    const raised = (headers = {}) => policies.length ? applyOnError(policies, request, { 'content-type': 'application/json', ...headers }) : headers;
    raised.active = policies.length > 0;
    return raised;
  }

  // With no apiId only the service scope applies.
  corsPolicies(service, apiId, scope) {
    const inbound = apiId === undefined ? (service.policies?.get(null)?.inbound ?? []) : this.effectiveInbound(service, apiId, scope);
    return inbound.filter(policy => policy.kind === 'cors');
  }

  registerService({ serviceName, gatewayUrl }) {
    const name = String(serviceName);
    const previous = this.services.get(name.toLowerCase());
    this.services.set(name.toLowerCase(), {
      ...previous,
      serviceName: name,
      gatewayUrl: gatewayUrl ?? `https://${name}.azure-api.net`,
      apis: previous?.apis ?? new Map(),
      since: previous?.registered ? previous.since : this.proxyOptions.flow?.now(),
      registered: true,
    });
  }

  // Resolves the subscription key (header or query, per the API's parameter names) against active
  // subscriptions whose scope covers the API. Returns { response } to reject or { subscription }.
  authorizeSubscription(service, api, req, url) {
    const names = api.properties.subscriptionKeyParameterNames;
    const key = req.headers[names.header.toLowerCase()] ?? url.searchParams.get(names.query);
    const apiId = api.apiId.toLowerCase();
    const matches = secretMatcher(key);
    const subscription = key ? [...(service.subscriptions?.values() ?? [])].find(item => item.state === 'active'
      && (matches(item.primaryKey) || matches(item.secondaryKey))
      && (item.scope.kind === 'all' || item.scope.kind === 'api' && item.scope.id === apiId
        || item.scope.kind === 'product' && Boolean(service.productApis?.get(item.scope.id)?.has(apiId)))) : undefined;
    // searchParams.delete re-serializes the whole query even when nothing matches; set-query-parameter needs it raw.
    if (subscription) { delete req.headers[names.header.toLowerCase()]; if (url.searchParams.has(names.query)) url.searchParams.delete(names.query); }
    if (subscription || !api.properties.subscriptionRequired) {
      const product = subscription?.scope.kind === 'product' ? service.products?.get(subscription.scope.id) : undefined;
      return { subscription: subscription ? { subscriptionId: subscription.subscriptionId, subscriptionName: subscription.displayName ?? subscription.subscriptionId,
        productId: product?.productId, productName: product?.displayName, userId: lastSegment(subscription.ownerId) } : {} };
    }
    // Bodies and challenge header captured from Azure.
    const challenge = { 'www-authenticate': `AzureApiManagementKey realm="https://${service.serviceName.toLowerCase()}.azure-api.net/${api.path}",name="${names.header}",type="header"` };
    return { response: { status: 401, headers: challenge, body: { statusCode: 401, message: key
      ? 'Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription.'
      : 'Access denied due to missing subscription key. Make sure to include subscription key when making requests to an API.' } } };
  }

  unregisterService(serviceName) {
    this.services.delete(String(serviceName).toLowerCase());
  }

  registerApi({ serviceName, apiId, properties = {} }) {
    const service = this.service(serviceName);
    const path = normalizeApiPath(properties.path);
    let operations = service.pendingOperations?.get(apiId) ?? new Map(), previousUrl;
    service.pendingOperations?.delete(apiId);
    for (const [previousPath, api] of service.apis) {
      if (api.apiId === apiId) { operations = api.operations; previousUrl = api.properties.serviceUrl; service.apis.delete(previousPath); }
    }
    if (previousUrl !== properties.serviceUrl) service.since = this.proxyOptions.flow?.now();
    service.apis.set(path.toLowerCase(), {
      apiId,
      path,
      operations,
      properties: {
        displayName: properties.displayName,
        serviceUrl: properties.serviceUrl,
        type: String(properties.type ?? properties.apiType ?? 'http').toLowerCase(),
        protocols: properties.protocols ?? ['https'],
        // Azure defaults an API to requiring a subscription key (captured 2026-12-10).
        subscriptionRequired: properties.subscriptionRequired ?? true,
        subscriptionKeyParameterNames: { header: properties.subscriptionKeyParameterNames?.header ?? 'Ocp-Apim-Subscription-Key',
          query: properties.subscriptionKeyParameterNames?.query ?? 'subscription-key' },
        ...(properties.mcpTools ? { mcpTools: properties.mcpTools } : {}),
      },
    });
  }

  unregisterApi({ serviceName, path, apiId }) {
    const service = this.services.get(String(serviceName).toLowerCase());
    if (!service) return;
    if (apiId !== undefined) {
      for (const [key, api] of service.apis) if (api.apiId === apiId) service.apis.delete(key);
    } else service.apis.delete(normalizeApiPath(path).toLowerCase());
  }

  registerOperation({ serviceName, apiId, operationId, properties }) {
    const service = this.service(serviceName);
    const api = [...service.apis.values()].find(item => item.apiId === apiId);
    const operations = api?.operations ?? (service.pendingOperations ??= new Map()).get(apiId) ?? new Map();
    if (!api) service.pendingOperations.set(apiId, operations);
    operations.set(operationId, { operationId, method: properties.method.toUpperCase(), urlTemplate: properties.urlTemplate,
      displayName: properties.displayName, description: properties.description, templateParameters: properties.templateParameters ?? [],
      request: properties.request });
  }

  unregisterOperation({ serviceName, apiId, operationId }) {
    const service = this.services.get(String(serviceName).toLowerCase());
    const api = [...(service?.apis.values() ?? [])].find(item => item.apiId === apiId);
    api?.operations.delete(operationId);
    service?.pendingOperations?.get(apiId)?.delete(operationId);
  }

  handler() {
    return (req, res) => this.handle(req, res).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      const invalidUrl = error instanceof URIError || error.code === 'ERR_INVALID_URL';
      sendError(res, invalidUrl ? 400 : 500, invalidUrl ? 'InvalidRequestUrl' : 'GlobalStackInternalError',
        invalidUrl ? 'The request URL is malformed.' : 'The gateway could not process the request.');
    });
  }

  async handle(req, res) {
    const called = this.calledService(req);
    if (called) recordOnFinish(this.proxyOptions.flow, res, { from: 'client', to: gatewayOf(called), kind: 'client-gateway', method: req.method, path: req.url });
    const url = new URL(req.url, 'http://localhost');
    const method = req.method.toUpperCase();

    if (method === 'GET' && url.pathname.startsWith('/_globalstack/apim/services/')) {
      const [, , , , serviceName, collection] = url.pathname.split('/');
      let decodedService;
      try { decodedService = decodeURIComponent(serviceName ?? '').toLowerCase(); }
      catch { return sendError(res, 400, 'InvalidRequest', 'Malformed percent-encoding in request path.'); }
      const service = this.services.get(decodedService);
      if (!service) return sendError(res, 404, 'ResourceNotFound', `API Management service '${serviceName}' was not found.`);
      if (collection !== 'apis') return sendError(res, 404, 'GlobalStackRouteNotImplemented', `No API Management inspection route handles ${url.pathname}.`);
      return sendJson(res, 200, {
        value: [...service.apis.values()],
      });
    }

    const serviceName = serviceFromHost(req.headers.host);
    if (!serviceName) {
      return sendError(res, 404, 'ResourceNotFound', 'The API Management gateway host was not found.');
    }
    const service = this.services.get(serviceName.toLowerCase());
    if (!service?.registered) {
      return sendError(res, 404, 'ResourceNotFound', `API Management service '${serviceName}' was not found.`);
    }

    const gatewayHost = `${serviceName.toLowerCase()}.azure-api.net`;
    const api = matchApi(service, url);
    if (api?.properties.type === 'websocket') return sendJson(res, 404, notFound);
    if (!api) {
      // Captured: with no matching API the service-scope cors policy still answers preflights and
      // terminates unmatched origins, but adds nothing to the 404.
      const cors = evaluateCors(this.corsPolicies(service), { method, headers: req.headers });
      if (cors?.response) return sendJson(res, cors.response.status, undefined, cors.response.headers);
      return sendJson(res, 404, notFound);
    }

    const operationPath = url.pathname.slice(api.path ? api.path.length + 1 : 0) || '/';
    const operationFor = verb => [...api.operations.values()].find(candidate => {
      if (candidate.method !== verb && candidate.method !== '*') return false;
      // The bound is on the whole template, query included.
      if (candidate.urlTemplate.length > urlTemplateLimit) return false;
      const [templatePath, query] = candidate.urlTemplate.split('?');
      if (!templateMatches(templatePath, operationPath)) return false;
      return !query || [...new URLSearchParams(query)].every(([key, value]) => {
        const actual = url.searchParams.get(key);
        return actual !== null && (/^\{[^{}]+\}$/.test(value) || actual === value);
      });
    });
    const mcp = api.properties.type === 'mcp';
    const operation = mcp ? undefined : operationFor(method);
    const access = this.authorizeSubscription(service, api, req, url);

    // cors runs before operation matching and the subscription key check (captured), so a preflight needs no key
    // and gateway errors carry the CORS headers. A preflight takes its operation scope from the method it asks about.
    if (req.headers.origin !== undefined) {
      const requested = method === 'OPTIONS' ? req.headers['access-control-request-method'] : undefined;
      const scoped = mcp ? undefined : requested === undefined ? operation : operationFor(requested);
      const cors = evaluateCors(this.corsPolicies(service, api.apiId, { productId: access.subscription?.productId, operationId: scoped?.operationId }),
        { method, headers: req.headers });
      if (cors?.response) return sendJson(res, cors.response.status, undefined, cors.response.headers);
      if (cors) addCorsHeaders(res, cors);
    }

    const scope = { productId: access.subscription?.productId, operationId: operation?.operationId };
    const raised = this.errorHeaders(service, api.apiId, scope, { headers: req.headers, ...access.subscription, ip: req.socket.remoteAddress, apiId: api.apiId, operationId: operation?.operationId });
    if (mcp) {
      if (access.response) return sendJson(res, access.response.status, access.response.body, raised(access.response.headers));
      return handleMcp(this, req, res, { service, api, url, method, gatewayHost, subscription: access.subscription });
    }
    if (!operation) return sendJson(res, 404, notFound, raised());
    if (access.response) return sendJson(res, access.response.status, access.response.body, raised(access.response.headers));
    const subscription = access.subscription;

    const inbound = this.effectiveInbound(service, api.apiId, scope), outbound = this.effectiveOutbound(service, api.apiId, scope);
    const backendPolicies = this.effectiveBackend(service, api.apiId, scope);
    if (outbound.length || backendPolicies.length || raised.active
      || inbound.some(policy => aiPolicyKinds.has(policy.kind) || policy.backendId || policy.backendKey || policy.remainingHeader || policy.totalHeader)
      || this.diagnostic(service, api.apiId, 'azuremonitor')?.largeLanguageModel?.logs === 'enabled') {
      return this.handleBuffered(req, res, { service, api, operation, url, method, gatewayHost, inbound, outbound, backendPolicies, subscription, raised });
    }
    const outcome = await this.runInbound(inbound, { headers: req.headers, ...subscription, url,
      ip: req.socket.remoteAddress, contentLength: Number(req.headers['content-length'] ?? 0), apiId: api.apiId, operationId: operation.operationId });
    if (outcome.response) return sendJson(res, outcome.response.status, outcome.response.body, outcome.response.headers);

    let target;
    try { target = backendTarget(outcome.baseUrl ?? api.properties.serviceUrl, api.path, url); }
    catch { return sendError(res, 502, 'BackendNotConfigured', 'A valid HTTP or HTTPS backend URL is required.'); }
    // resolveBackend (optional) maps a backend URL onto a local listener while keeping its Host header.
    const resolved = this.proxyOptions.resolveBackend?.(target);
    recordOnFinish(this.proxyOptions.flow, res, { from: gatewayHost, to: target.host, kind: 'gateway-backend', method, path: target.pathname });
    if (this.gatewayLogSink) {
      const correlationId = randomUUID(), started = this.now();
      res.once('close', () => this.logGateway(service, api, { correlationId, started, method, url, gatewayHost, operationId: operation.operationId, status: res.statusCode,
        dependencies: [{ target: target.host, name: `${method} ${target.pathname}`, status: res.statusCode, ms: this.now() - started, backend: true, url: target.href }] }));
    }
    const headerOverrides = { ...(resolved ? { host: target.host } : {}), ...outcome.headers };
    // Azure's default forward-request timeout is 300 seconds.
    return forwardBackend(req, res, resolved ?? target, { timeoutMs: 300000, ...this.proxyOptions, headerOverrides, outbound: resolved ? null : outboundContext(service, `apis/${api.apiId}`) });
  }

  // Applies a backend entity's credentials (header, query, authorization and managed identity) to an outgoing call.
  async applyCredentials(backend, target, headers, service) {
    const credentials = backend?.credentials ?? {};
    for (const [name, values] of Object.entries(credentials.header ?? {})) headers[name.toLowerCase()] = [values].flat().join(',');
    for (const [name, values] of Object.entries(credentials.query ?? {})) for (const value of [values].flat()) target.searchParams.append(name, value);
    if (credentials.authorization?.scheme) headers.authorization = `${credentials.authorization.scheme} ${credentials.authorization.parameter ?? ''}`.trim();
    if (credentials.managedIdentity && this.managedIdentityToken) {
      headers.authorization = `Bearer ${await this.managedIdentityToken({ ...credentials.managedIdentity, serviceName: service?.serviceName })}`;
    }
  }

  // Calls the service's backends from inside policies (embeddings, Content Safety), and connects the
  // policy runtime to the semantic cache and the token metric sink.
  gatewayFor(service, api, gatewayHost, dependencies = []) {
    return {
      // systemAssigned: the call authenticates with the gateway's system-assigned identity (semantic cache embeddings).
      callBackend: async (backendId, { path = '', query = {}, body, systemAssigned = false }) => {
        const selected = this.backendRegistry.select(service, backendId);
        if (selected.failure) throw new Error(selected.failure.reason ?? 'Backend unavailable');
        const target = new URL(selected.backend.url);
        if (path) target.pathname = target.pathname.replace(/\/$/, '') + path;
        for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
        const headers = { 'content-type': 'application/json', accept: 'application/json', host: target.host };
        await this.applyCredentials(selected.backend, target, headers, service);
        if (systemAssigned && !headers.authorization && this.managedIdentityToken) {
          headers.authorization = `Bearer ${await this.managedIdentityToken({ resource: 'https://cognitiveservices.azure.com', serviceName: service.serviceName })}`;
        }
        const resolved = this.proxyOptions.resolveBackend?.(target), started = Date.now();
        let response;
        try {
          response = await this.callUpstream(gatewayHost, target, resolved, { method: 'POST', headers, body: Buffer.from(JSON.stringify(body)), timeoutMs: this.proxyOptions.policyCallTimeoutMs ?? 30000,
            outbound: outboundContext(service, `backends/${selected.backend.name}`) });
        }
        catch (error) { this.backendRegistry.report(service, selected.backend.name, { error }); throw error; }
        const raw = await readStream(response);
        this.backendRegistry.report(service, selected.backend.name, { status: response.statusCode, retryAfter: response.headers['retry-after'] });
        dependencies.push({ target: target.host, name: `POST ${target.pathname}`, status: response.statusCode, ms: Date.now() - started });
        let json; try { json = JSON.parse(raw.toString('utf8')); } catch { json = undefined; }
        return { status: response.statusCode, json };
      },
      semanticCache: () => {
        const caches = [...(service.caches ?? new Map())];
        const [cacheId, cache] = caches.find(([, item]) => String(item.useFromLocation ?? 'default').toLowerCase() === 'default') ?? caches[0] ?? [];
        if (!cache || cache.available === false || this.proxyOptions.cacheReachable?.({ serviceName: service.serviceName, cacheResourceId: cache.resourceId }) === false) return null;
        const key = `${service.serviceName.toLowerCase()}/${cacheId}`;
        return { lookup: (partition, vector, threshold) => this.semanticCaches.lookup(key, partition, vector, threshold),
          store: (partition, vector, response, duration) => this.semanticCaches.store(key, partition, vector, response, duration) };
      },
      // Emitted only when the API (or service) Application Insights diagnostic has custom metrics enabled, as on Azure.
      emitTokenMetric: ({ namespace, dimensions, usage }) => {
        const diagnostic = this.diagnostic(service, api.apiId, 'applicationinsights');
        const logger = diagnostic?.metrics === true ? service.loggers?.get(lastSegment(diagnostic.loggerId)) : undefined;
        if (!logger) return;
        const instrumentationKey = logger.credentials?.instrumentationKey ?? /InstrumentationKey=([^;]+)/i.exec(logger.credentials?.connectionString ?? '')?.[1];
        const time = new Date(this.now()).toISOString();
        for (const [name, value] of [['Total Tokens', usage.total], ['Prompt Tokens', usage.prompt], ['Completion Tokens', usage.completion]]) {
          const record = { time, serviceName: service.serviceName, namespace, name, value, dimensions: { ...dimensions },
            logger: { loggerId: lastSegment(diagnostic.loggerId), resourceId: logger.resourceId, instrumentationKey } };
          remember(this.tokenMetrics, record);
          this.metricsSink?.(record);
        }
      },
    };
  }

  // Path for policies that need the request body or the backend response (AI gateway policies,
  // backend entities and pools, LLM logging). The body is buffered; event streams pass through.
  async handleBuffered(req, res, { service, api, operation, url, method, gatewayHost, inbound, outbound, backendPolicies = [], subscription, raised = headers => headers }) {
    let body;
    try { body = await readStream(req, 8 * 1024 * 1024); }
    catch { return sendError(res, 413, 'RequestBodyTooLarge', 'The gateway request exceeds the local size limit.', raised()); }
    let json;
    try { json = body.length ? parseBoundedJson(body.toString('utf8'), { maxScalars: maxVectorScalars }) : undefined; } catch (error) {
      // Forwarding it unread would let the body pass the policies that inspect it.
      if (error instanceof JsonShapeError) return sendError(res, error.status, error.code, error.message, raised());
    }
    const correlationId = randomUUID(), started = this.now();
    const dependencies = [];
    const request = { headers: req.headers, ...subscription, url, ip: req.socket.remoteAddress, contentLength: body.length, body, json, apiId: api.apiId, correlationId,
      operationId: operation.operationId, variables: {}, region: 'local', gateway: this.gatewayFor(service, api, gatewayHost, dependencies) };
    if (this.gatewayLogSink) res.once('close', () => this.logGateway(service, api, { correlationId, started, method, url, gatewayHost, operationId: operation.operationId, status: res.statusCode, dependencies }));
    const outcome = await this.runInbound(inbound, request);
    if (outcome.response) {
      const { status, body: responseBody, raw, headers = {} } = outcome.response;
      if (!raw) return sendJson(res, status, responseBody, outcome.error ? raised(headers) : headers);
      res.writeHead(status, { ...headers, 'content-length': raw.length });
      return res.end(raw);
    }

    if (outcome.bodyFields && json && typeof json === 'object') { json = { ...json, ...outcome.bodyFields }; body = Buffer.from(JSON.stringify(json)); }
    const retry = backendPolicies.find(policy => policy.kind === 'retry');
    let backend, target, upstream;
    // retry re-selects the backend on each attempt, so a pool fails over once a member's breaker trips.
    for (let attempt = 0; ; attempt++) {
      backend = undefined;
      if (outcome.backendId) {
        const selected = this.backendRegistry.select(service, outcome.backendId);
        if (selected.failure) return sendJson(res, selected.failure.status, selected.failure.body, raised());
        backend = selected.backend;
      }
      try {
        if (outcome.rewrite) {
          const base = new URL(backend?.url ?? outcome.baseUrl ?? api.properties.serviceUrl), rewritten = new URL(outcome.rewrite, 'http://template');
          if (!['http:', 'https:'].includes(base.protocol)) throw new Error('unsupported');
          base.pathname = `${base.pathname.replace(/\/$/, '')}${rewritten.pathname}`;
          base.search = rewritten.search;
          target = base;
        } else target = backendTarget(backend?.url ?? outcome.baseUrl ?? api.properties.serviceUrl, api.path, url);
      }
      catch { return sendError(res, 502, 'BackendNotConfigured', 'A valid HTTP or HTTPS backend URL is required.', raised()); }
      const headers = endToEndHeaders(req.headers);
      delete headers['x-forwarded-host']; delete headers['x-globalstack-edge-host'];
      headers.host = target.host;
      if (outcome.bodyFields) headers['content-length'] = String(body.length);
      for (const [name, value] of Object.entries(outcome.headers)) { if (value === null) delete headers[name]; else headers[name] = value; }
      if (outcome.managedIdentity && this.managedIdentityToken) {
        headers.authorization = `Bearer ${await this.managedIdentityToken({ ...outcome.managedIdentity, serviceName: service.serviceName })}`;
      }
      await this.applyCredentials(backend, target, headers, service);
      const resolved = this.proxyOptions.resolveBackend?.(target);
      const sent = this.now();
      try { upstream = await this.callUpstream(gatewayHost, target, resolved, { method, headers, body, timeoutMs: this.proxyOptions.timeoutMs ?? 300000, outbound: outboundContext(service, `apis/${api.apiId}`) }); }
      catch (error) {
        if (backend) this.backendRegistry.report(service, backend.name, { error });
        if (retry && attempt < retry.count && retry.test({ ...request, responseStatus: 502 })) continue;
        return error.code === 'BackendTimeout' ? sendError(res, 504, 'BackendTimeout', 'The configured backend did not finish within the local timeout.', raised())
          : sendError(res, 502, 'BackendConnectionFailure', backendFailureMessage(error), raised());
      }
      const attemptStatus = upstream.statusCode ?? 502;
      dependencies.push({ target: target.host, name: `${method} ${target.pathname}`, status: attemptStatus, ms: this.now() - sent, backend: true, url: target.href });
      if (retry && attempt < retry.count && retry.test({ ...request, responseStatus: attemptStatus })) {
        if (backend) this.backendRegistry.report(service, backend.name, { status: attemptStatus, retryAfter: upstream.headers['retry-after'] });
        upstream.resume();
        continue;
      }
      break;
    }
    const status = upstream.statusCode ?? 502;
    if (backend) this.backendRegistry.report(service, backend.name, { status, retryAfter: upstream.headers['retry-after'] });
    const responseHeaders = endToEndHeaders(upstream.headers);
    const set = (name, value) => { responseHeaders[name.toLowerCase()] = String(value); };
    const result = { status, backendId: backend?.name ?? '', usage: null, streamed: false, cacheHit: false };
    const log = responseMessages => this.logLlm(service, api, { url, json, result, correlationId, started, responseMessages });

    if (String(upstream.headers['content-type'] ?? '').startsWith('text/event-stream')) {
      result.streamed = true;
      for (const step of outcome.after) step.headers?.(set);
      for (const policy of outbound) if (policy.kind === 'set-header') set(policy.name, policy.values.map(value => value(request)).join(','));
      delete responseHeaders['content-length'];
      res.writeHead(status, responseHeaders);
      const accumulator = createStreamAccumulator();
      try {
        for await (const chunk of upstream) { accumulator.push(chunk); res.write(chunk); }
      } catch { res.destroy(); return; }
      const { text, usage, model } = accumulator.finish();
      Object.assign(result, { usage, model, estimatedCompletion: usage ? undefined : estimateTokens(text) });
      res.end();
      for (const step of outcome.after) step.complete?.(result);
      return log([{ role: 'assistant', content: text }]);
    }

    let raw;
    try { raw = await readStream(upstream); }
    catch { return sendError(res, 502, 'BackendResponseTooLarge', 'The backend response exceeds the local size limit.'); }
    let responseJson; try { responseJson = JSON.parse(raw.toString('utf8')); } catch { responseJson = undefined; }
    Object.assign(result, { usage: usageOf(responseJson), model: responseJson?.model });
    for (const step of outcome.after) step.complete?.(result);
    for (const step of outcome.after) step.headers?.(set);
    for (const policy of outbound) if (policy.kind === 'set-header') set(policy.name, policy.values.map(value => value(request)).join(','));
    const store = outbound.find(policy => policy.kind === 'llm-semantic-cache-store' && (!policy.when || policy.when({ ...request, responseStatus: status })));
    if (store && request.semanticCache && (status === 200 || store.cacheResponse && status >= 200 && status < 300)) {
      const { cache, partition, vector } = request.semanticCache;
      cache.store(partition, vector, { status, headers: { 'content-type': upstream.headers['content-type'] ?? 'application/json' }, raw }, store.duration);
    }
    res.writeHead(status, { ...responseHeaders, 'content-length': raw.length });
    res.end(raw);
    return log(responseJson?.choices?.map(choice => choice.message).filter(Boolean)
      ?? (responseText(responseJson) ? [{ role: 'assistant', content: responseText(responseJson) }] : []));
  }

  // One record per gateway request: the source for ApiManagementGatewayLogs rows and, when the API or service has
  // an Application Insights diagnostic, for request and dependency telemetry.
  // Called when a response closes, outside the request's handler, where an error would end the process.
  logGateway(service, api, record) {
    try { this.writeGatewayLog(service, api, record); }
    catch (error) { console.error(`[globalstack] API Management: a gateway log was not written: ${JSON.stringify(String(error?.message).slice(0, 1024))}`); }
  }

  writeGatewayLog(service, api, { correlationId, started, method, url, gatewayHost, operationId, status, dependencies }) {
    const diagnostic = this.diagnostic(service, api.apiId, 'applicationinsights');
    const logger = diagnostic ? service.loggers?.get(lastSegment(diagnostic.loggerId)) : undefined;
    const backend = dependencies.findLast(item => item.backend);
    this.gatewayLogSink({ time: new Date(started).toISOString(), durationMs: this.now() - started, correlationId, serviceName: service.serviceName, apiId: api.apiId,
      operationId, method, url: `https://${gatewayHost}${url.pathname}`, status, backendUrl: backend?.url ?? '', backendStatus: backend?.status ?? null,
      dependencies: dependencies.map(({ target, name, status: code, ms }) => ({ target, name, status: code, ms })),
      logger: logger ? { resourceId: logger.resourceId,
        instrumentationKey: logger.credentials?.instrumentationKey ?? /InstrumentationKey=([^;]+)/i.exec(logger.credentials?.connectionString ?? '')?.[1] } : null });
  }

  // Writes ApiManagementGatewayLlmLog rows when the API's azuremonitor diagnostic enables LLM logs.
  // Messages are logged only when requested, split into maxSizeInBytes chunks (default 32 KB) with sequence numbers.
  logLlm(service, api, { url, json, result, correlationId, started, responseMessages }) {
    const settings = this.diagnostic(service, api.apiId, 'azuremonitor')?.largeLanguageModel;
    if (settings?.logs !== 'enabled' || !promptMessages(json)) return;
    const chunks = (config, messages) => {
      if (config?.messages !== 'all') return [];
      const text = JSON.stringify(messages).slice(0, 2 * 1024 * 1024), size = Math.max(1, Number(config.maxSizeInBytes ?? 32768));
      const parts = [];
      for (let offset = 0; offset < text.length; offset += size) parts.push(text.slice(offset, offset + size));
      return parts;
    };
    const requestParts = chunks(settings.requests, json.messages ?? json.input ?? json.prompt);
    const responseParts = chunks(settings.responses, responseMessages);
    const usage = result.usage ?? { prompt: 0, completion: 0, total: 0 };
    const deployment = /\/deployments\/([^/]+)/.exec(url.pathname)?.[1] ?? json.model ?? '';
    const parse = text => { try { return JSON.parse(text); } catch { return text; } };
    for (let index = 0; index < Math.max(1, requestParts.length, responseParts.length); index++) {
      const row = { TimeGenerated: new Date(started).toISOString(), CorrelationId: correlationId, RequestId: correlationId, Region: 'local',
        ApiId: api.apiId, OperationName: url.pathname, ApiVersion: url.searchParams.get('api-version') ?? '', DeploymentName: deployment,
        ModelName: result.model ?? '', PromptTokens: usage.prompt, CompletionTokens: usage.completion, TotalTokens: usage.total,
        IsStreamCompletion: result.streamed, SequenceNumber: index,
        RequestMessages: requestParts.length === 1 ? parse(requestParts[0]) : requestParts[index] ?? null,
        ResponseMessages: responseParts.length === 1 ? parse(responseParts[0]) : responseParts[index] ?? null,
        ServiceName: service.serviceName, Type: 'ApiManagementGatewayLlmLog' };
      remember(this.llmLogs, row);
      this.llmLogSink?.(row);
    }
  }
}

function matchApi(service, url) {
  const path = url.pathname.toLowerCase();
  return [...service.apis.values()].filter(candidate => {
    const prefix = `/${candidate.path.toLowerCase()}`;
    return !candidate.path || path === prefix || path.startsWith(`${prefix}/`);
  }).sort((left, right) => right.path.length - left.path.length)[0];
}

function rejectUpgrade(socket, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  const reason = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests', 502: 'Bad Gateway' }[status] ?? 'Error';
  const lines = [`HTTP/1.1 ${status} ${reason}`, 'content-type: application/json', `content-length: ${Buffer.byteLength(payload)}`, 'connection: close',
    ...Object.entries(headers).filter(([name, value]) => value !== null && name !== 'content-type').map(([name, value]) => `${name}: ${value}`)];
  socket.end(`${lines.join('\r\n')}\r\n\r\n${payload}`);
}

// WebSocket APIs: inbound policies run on the handshake (Azure's onHandshake operation); the
// connection is then tunnelled to the configured ws/wss backend URL unchanged.
ApiManagementRouter.prototype.handleUpgrade = async function handleUpgrade(req, socket, head) {
  socket.on('error', () => socket.destroy());
  const called = this.calledService(req);
  const finishClient = startHop(called && this.proxyOptions.flow, { from: 'client', to: called && gatewayOf(called), kind: 'websocket', method: 'GET', path: req.url });
  socket.once('close', () => finishClient(0));
  const reject = (status, body, headers) => { finishClient(status); rejectUpgrade(socket, status, body, headers); };
  const url = new URL(req.url, 'http://localhost');
  const serviceName = serviceFromHost(req.headers.host);
  const service = serviceName && this.services.get(serviceName.toLowerCase());
  if (!service?.registered) return reject(404, { statusCode: 404, message: 'Resource not found' });
  const gatewayHost = `${serviceName.toLowerCase()}.azure-api.net`, { flow } = this.proxyOptions;
  const api = matchApi(service, url);
  if (!api || api.properties.type !== 'websocket' || withoutTrailing(url.pathname, '/').toLowerCase() !== `/${api.path.toLowerCase()}`) {
    return reject(404, { statusCode: 404, message: 'Resource not found' });
  }
  const request = { headers: req.headers, url, ip: req.socket.remoteAddress, contentLength: 0, apiId: api.apiId };
  const outcome = await this.runInbound(this.effectiveInbound(service, api.apiId), request);
  if (outcome.response) {
    const headers = outcome.error ? this.errorHeaders(service, api.apiId, {}, request)(outcome.response.headers) : outcome.response.headers;
    return reject(outcome.response.status, outcome.response.body, headers);
  }
  let target;
  try {
    target = new URL(outcome.baseUrl ?? api.properties.serviceUrl);
    if (!['ws:', 'wss:'].includes(target.protocol) || target.username || target.password) throw new Error('scheme');
  } catch { return reject(502, { statusCode: 502, message: 'A ws or wss backend URL is required.' }); }
  for (const [key, value] of url.searchParams) target.searchParams.append(key, value);
  const headers = { ...endToEndHeaders(req.headers), host: target.host, connection: 'Upgrade', upgrade: 'websocket' };
  for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) if (req.headers[name]) headers[name] = req.headers[name];
  delete headers['x-forwarded-host'];
  for (const [name, value] of Object.entries(outcome.headers ?? {})) { if (value === null) delete headers[name]; else headers[name] = value; }
  if (socket.destroyed) return;
  const finishBackend = startHop(flow, { from: gatewayHost, to: target.host, kind: 'websocket', method: 'GET', path: target.pathname });
  const secure = target.protocol === 'wss:';
  const local = this.proxyOptions.resolveBackend?.(new URL(`${secure ? 'https' : 'http'}://${target.host}${target.pathname}${target.search}`));
  const upstream = local
    ? (local.protocol === 'https:' ? httpsRequest : httpRequest)({ hostname: local.hostname, port: local.port || (local.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`, method: 'GET', headers, timeout: 15000 })
    : outboundRequest({ protocol: secure ? 'https:' : 'http:', hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || (secure ? 443 : 80),
      path: `${target.pathname}${target.search}`, method: 'GET', headers, timeout: 15000, outbound: outboundContext(service, `apis/${api.apiId}`) });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  socket.once('close', () => upstream.destroy());
  upstream.on('error', () => { finishBackend(502); if (!socket.destroyed) reject(502, { statusCode: 502, message: 'The backend did not accept the WebSocket connection.' }); });
  upstream.on('response', response => {
    finishBackend(response.statusCode);
    const body = []; response.on('data', chunk => body.push(chunk));
    response.on('end', () => reject(response.statusCode, { statusCode: response.statusCode, message: 'The backend rejected the WebSocket handshake.' }));
  });
  upstream.on('upgrade', (response, backend, backendHead) => {
    finishBackend(101);
    finishClient(101);
    const lines = [`HTTP/1.1 101 Switching Protocols`, ...Object.entries(response.headers).flatMap(([name, value]) => [value].flat().map(item => `${name}: ${item}`))];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (backendHead?.length) socket.write(backendHead);
    if (head?.length) backend.write(head);
    backend.pipe(socket); socket.pipe(backend);
    const close = () => { backend.destroy(); socket.destroy(); };
    backend.on('error', close); socket.on('error', close); backend.on('close', close); socket.on('close', close);
  });
  upstream.end();
};

export function outboundContext(service, child) {
  return { feature: 'apiManagement', resourceId: `service/${service.serviceName}/${child}` };
}

export function createApiManagementRouter(options) {
  return new ApiManagementRouter(options);
}

export function createApiManagementRouterServer(router = createApiManagementRouter()) {
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, withHostAllowlist(router.handler()));
  // Upgrades bypass the request handler, so they need the same Host and Origin checks.
  const isAllowedHost = createHostAllowlist();
  const isAllowedOrigin = createOriginAllowlist();
  server.on('upgrade', (req, socket, head) => {
    if (!isAllowedHost(req.headers.host) || !isAllowedOrigin(req.headers.origin, req.headers.host)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    router.handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });
  return server;
}
