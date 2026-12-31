import { plainHost, recordOnFinish, startHop } from './flow-recorder.mjs';
import { createServer, request as httpRequest } from 'node:http';
import { forwardedHost, forwardedProtocol, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { wildcardLimits, wildcardMatches } from '../../core/src/wildcard-match.mjs';
import { URL } from 'node:url';
import { request as httpsRequest } from 'node:https';
import { outboundRequest } from './outbound-policy.mjs';
import { relayHead } from '../../core/src/relay-head.mjs';

function sendJson(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, {
    error: {
      code,
      message,
    },
  });
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks);
}

function stripHopByHopHeaders(headers = {}) {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => ![
      'connection',
      'content-length',
      'transfer-encoding',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'upgrade',
    ].includes(String(key).toLowerCase())),
  );
}

function hostNameFromHeader(host) {
  return String(host ?? '').split(':')[0].toLowerCase();
}

function requestHostName(headers) {
  return hostNameFromHeader(forwardedHost(headers) ?? headers['x-globalstack-edge-host'] ?? headers.host);
}

function normalizeOrigins(origins) {
  if (!Array.isArray(origins)) return [];
  return origins
    .map(origin => ({
      name: String(origin?.name ?? ''),
      hostName: origin?.properties?.hostName ?? origin?.hostName ?? null,
      httpPort: origin?.properties?.httpPort ?? origin?.httpPort ?? null,
      httpsPort: origin?.properties?.httpsPort ?? origin?.httpsPort ?? null,
    }))
    .filter(origin => origin.name && origin.hostName);
}

function normalizePatterns(patterns) {
  if (!Array.isArray(patterns)) return [];
  // The management API refuses more patterns than this for a route. From any other source the rest are not consulted,
  // and a pattern that is too long stays in the list and matches nothing, so the route never widens.
  return patterns
    .map(pattern => String(pattern ?? '').trim())
    .filter(Boolean)
    .slice(0, wildcardLimits.patterns);
}

export class EdgeRouter {
  constructor({ wafEvaluator = null, resolveOrigin = null, flow = null } = {}) {
    this.flow = flow;
    flow?.coverage.add(source => {
      if (source === 'client') return [...this.endpointsByHost.values()].map(endpoint => [endpoint.hostName, endpoint.since]);
      const endpoint = this.endpointsByHost.get(source);
      return endpoint && this.forwards(endpoint) ? endpoint.origins.map(origin => [origin.hostName, endpoint.since]) : [];
    });
    this.endpointsByHost = new Map();
    this.wafEvaluator = wafEvaluator;
    // Optional: maps an origin host to a local listener. When set, Front Door endpoints forward to their origin.
    this.resolveOrigin = resolveOrigin;
  }

  registerEndpoint({
    endpointName,
    hostName,
    kind = 'cdn',
    enabledState = 'Enabled',
    origins = [],
    isHttpAllowed = true,
    isHttpsAllowed = true,
    routePatterns = [],
    wafPolicyId,
    wafPolicyName = null,
    proxyMode = null,
    metadata = {},
  }) {
    const normalizedHost = hostNameFromHeader(hostName);
    const existing = this.endpointsByHost.get(normalizedHost) ?? {};
    const normalizedOrigins = normalizeOrigins(origins);
    const normalizedPatterns = normalizePatterns(routePatterns);
    const hasWafPolicyId = Object.hasOwn(arguments[0] ?? {}, 'wafPolicyId');
    const hasWafPolicyName = Object.hasOwn(arguments[0] ?? {}, 'wafPolicyName');
    const nextOrigins = normalizedOrigins.length > 0 ? normalizedOrigins : (existing.origins ?? []);
    this.endpointsByHost.set(normalizedHost, {
      endpointName: String(endpointName ?? existing.endpointName ?? normalizedHost),
      hostName: normalizedHost,
      kind: kind ?? existing.kind ?? 'cdn',
      enabledState: enabledState ?? existing.enabledState ?? 'Enabled',
      origins: nextOrigins,
      since: JSON.stringify(existing.origins) === JSON.stringify(nextOrigins) ? existing.since : this.flow?.now(),
      isHttpAllowed: isHttpAllowed ?? existing.isHttpAllowed ?? true,
      isHttpsAllowed: isHttpsAllowed ?? existing.isHttpsAllowed ?? true,
      routePatterns: normalizedPatterns.length > 0 ? normalizedPatterns : (existing.routePatterns ?? []),
      wafPolicyId: hasWafPolicyId ? (wafPolicyId ?? null) : (existing.wafPolicyId ?? null),
      wafPolicyName: hasWafPolicyName ? (wafPolicyName ?? null) : (existing.wafPolicyName ?? null),
      proxyMode: proxyMode ?? existing.proxyMode ?? null,
      metadata: metadata ?? existing.metadata ?? {},
      nextOriginIndex: existing.nextOriginIndex ?? 0,
    });
  }

  unregisterEndpoint(hostName) {
    this.endpointsByHost.delete(hostNameFromHeader(hostName));
  }

  endpoints() {
    return [...this.endpointsByHost.values()].map(endpoint => ({
      ...endpoint,
      nextOriginIndex: undefined,
      since: undefined,
    }));
  }

  // Other endpoints answer with their routing and call no origin.
  forwards(endpoint) { return endpoint.proxyMode === 'http-forward' || endpoint.kind === 'frontdoor' && Boolean(this.resolveOrigin); }

  selectOrigin(endpoint) {
    const origins = endpoint.origins ?? [];
    if (origins.length === 0) return null;
    const index = endpoint.nextOriginIndex ?? 0;
    endpoint.nextOriginIndex = (index + 1) % origins.length;
    return origins[index];
  }

  async proxyToOrigin(endpoint, origin, req, res, body) {
    const protocol = forwardedProtocol(req.headers) ?? 'http';
    const requestFn = protocol === 'https' ? httpsRequest : httpRequest;
    const originPort = protocol === 'https'
      ? Number(origin.httpsPort ?? origin.httpPort ?? 0)
      : Number(origin.httpPort ?? origin.httpsPort ?? 0);
    if (!origin?.hostName || !originPort) {
      sendError(res, 502, 'OriginNotConfigured', `The endpoint '${endpoint.endpointName}' has no routable origin.`);
      return;
    }
    const headers = {
      ...stripHopByHopHeaders(req.headers),
      host: origin.hostName,
      'content-length': String(Buffer.byteLength(body)),
    };
    delete headers['x-forwarded-host'];
    delete headers['x-globalstack-edge-host'];
    const resolved = this.resolveOrigin?.({ hostName: origin.hostName, port: originPort, protocol });
    const recordHop = startHop(this.flow, { from: endpoint.hostName, to: origin.hostName, kind: 'edge-origin', method: req.method, path: req.url });
    let relayed = null;
    // An origin that a local cluster registered, or that resolveOrigin mapped, is one the emulator chose. Any other is named by the resource.
    const named = !resolved && endpoint.proxyMode !== 'http-forward';
    const upstream = (named ? outboundRequest : resolved ? (resolved.protocol === 'https' ? httpsRequest : httpRequest) : requestFn)({
      ...(named ? { protocol: `${protocol}:`, outbound: { feature: 'frontDoor', resourceId: `${endpoint.kind}/${endpoint.endpointName}` } } : {}),
      method: req.method,
      hostname: resolved?.hostname ?? origin.hostName,
      port: resolved?.port ?? originPort,
      ...(resolved?.ca ? { ca: resolved.ca } : {}),
      path: req.url,
      headers,
    }, (upstreamRes) => {
      if (!relayHead(res, upstreamRes.statusCode, {
        ...stripHopByHopHeaders(upstreamRes.headers),
        'x-globalstack-edge-route': `${endpoint.kind}/${endpoint.endpointName}`,
        ...(endpoint.wafPolicyName ? { 'x-globalstack-waf-policy': endpoint.wafPolicyName } : {}),
        'x-globalstack-origin-host': origin.hostName,
      })) {
        upstreamRes.destroy();
        recordHop(502);
        return sendError(res, 502, 'OriginResponseInvalid', `The endpoint '${endpoint.endpointName}' origin '${origin.hostName}:${originPort}' answered with a status or headers that cannot be relayed.`);
      }
      relayed = upstreamRes;
      upstreamRes.once('end', () => recordHop(upstreamRes.statusCode));
      // pipe() leaves the client response open when the origin drops the connection before the body ends.
      upstreamRes.once('close', () => { if (!upstreamRes.complete) { recordHop(502); if (!res.destroyed) res.destroy(); } });
      upstreamRes.pipe(res);
    });
    upstream.on('error', (error) => {
      recordHop(502);
      // An origin can fail after its answer has begun. An answer that arrived whole is still delivered; any other is cut short.
      if (res.headersSent) { if (!relayed?.complete && !res.writableEnded) res.destroy(); return; }
      sendError(res, 502, 'OriginUnavailable', `The endpoint '${endpoint.endpointName}' origin '${origin.hostName}:${originPort}' failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Without this an answer that its client no longer reads stays open.
    const clientGone = () => { recordHop(0); if (!res.writableFinished) upstream.destroy(); };
    if (res.closed) return clientGone();
    res.once('close', clientGone);
    if (body.length > 0) upstream.write(body);
    upstream.end();
  }

  handler() {
    return async (req, res) => {
      const hostName = requestHostName(req.headers);
      if (this.endpointsByHost.has(plainHost(hostName))) recordOnFinish(this.flow, res, { from: 'client', to: hostName, kind: 'client-edge', method: req.method, path: req.url });
      const url = new URL(req.url, 'http://localhost');
      const method = req.method.toUpperCase();

      if (method === 'GET' && url.pathname === '/_globalstack/edge/endpoints') {
        return sendJson(res, 200, { value: this.endpoints() });
      }

      const endpoint = this.endpointsByHost.get(hostName);
      if (!endpoint) {
        return sendError(res, 404, 'EndpointNotFound', `The Front Door/CDN endpoint host '${hostName}' was not found.`);
      }

      if (endpoint.enabledState === 'Disabled') {
        return sendError(res, 403, 'EndpointDisabled', `The Front Door/CDN endpoint '${endpoint.endpointName}' is disabled.`);
      }

      const protocol = forwardedProtocol(req.headers) ?? 'http';
      if (protocol === 'http' && endpoint.isHttpAllowed === false) {
        return sendError(res, 403, 'ProtocolNotAllowed', `HTTP is disabled for endpoint '${endpoint.endpointName}'.`);
      }
      if (protocol === 'https' && endpoint.isHttpsAllowed === false) {
        return sendError(res, 403, 'ProtocolNotAllowed', `HTTPS is disabled for endpoint '${endpoint.endpointName}'.`);
      }

      const routePatterns = endpoint.routePatterns ?? [];
      if (routePatterns.length > 0 && !routePatterns.some(pattern => wildcardMatches(pattern, url.pathname))) {
        return sendError(res, 404, 'RouteNotFound', `No Front Door/CDN route matched '${url.pathname}' for endpoint '${endpoint.endpointName}'.`);
      }

      const body = await readRequestBody(req);

      if ((endpoint.wafPolicyId || endpoint.wafPolicyName) && this.wafEvaluator) {
        await this.wafEvaluator.turn?.();
        const wafVerdict = this.wafEvaluator.evaluate({
          policyRef: endpoint.wafPolicyId ?? null,
          policyName: endpoint.wafPolicyName,
          request: {
            headers: req.headers,
            method,
            uri: url.pathname,
            path: url.pathname,
            queryString: url.search,
            body,
            remoteAddress: req.socket?.remoteAddress ?? null,
          },
        });
        if (wafVerdict.action === 'Redirect') {
          return sendJson(res, wafVerdict.statusCode ?? 302, {
            waf: wafVerdict,
          }, {
            ...Object.fromEntries(Object.entries(wafVerdict.headers ?? {})),
            ...(wafVerdict.policyName ? { 'x-globalstack-waf-policy': wafVerdict.policyName } : {}),
            'x-globalstack-waf-action': wafVerdict.action,
          });
        }
        if (wafVerdict.action === 'Error') {
          return sendJson(res, wafVerdict.statusCode, {
            error: {
              code: wafVerdict.errorCode,
              message: `The WAF policy '${wafVerdict.policyName}' could not evaluate this request, which was not forwarded. ${wafVerdict.detail}`,
            },
            waf: wafVerdict,
          }, {
            'x-globalstack-waf-policy': wafVerdict.policyName,
            'x-globalstack-waf-action': wafVerdict.action,
          });
        }
        if (['Block', 'CAPTCHA', 'JSChallenge'].includes(wafVerdict.action)) {
          return sendJson(res, wafVerdict.statusCode ?? 403, {
            error: {
              code: wafVerdict.errorCode ?? 'WebApplicationFirewallRequestBlocked',
              message: `The WAF policy '${wafVerdict.policyName ?? endpoint.wafPolicyName ?? endpoint.wafPolicyId}' blocked this request.`,
            },
            waf: wafVerdict,
          }, {
            ...(wafVerdict.policyName ? { 'x-globalstack-waf-policy': wafVerdict.policyName } : {}),
            'x-globalstack-waf-action': wafVerdict.action,
          });
        }
      }

      const origin = endpoint.proxyMode ? this.selectOrigin(endpoint) : (endpoint.origins[0] ?? null);
      if (endpoint.kind === 'cdn' && !origin) {
        return sendError(res, 502, 'OriginNotConfigured', `The CDN endpoint '${endpoint.endpointName}' has no configured origin.`);
      }

      if (this.forwards(endpoint) && (origin || endpoint.proxyMode === 'http-forward')) {
        if (!origin) {
          return sendError(res, 502, 'OriginNotConfigured', `The endpoint '${endpoint.endpointName}' has no configured origin.`);
        }
        await this.proxyToOrigin(endpoint, origin, req, res, body);
        return;
      }

      return sendJson(res, 200, {
        endpointName: endpoint.endpointName,
        hostName: endpoint.hostName,
        kind: endpoint.kind,
        method,
        path: url.pathname,
        query: url.search,
        protocol,
        originHost: origin?.hostName ?? null,
        cacheStatus: 'Configured',
        routePatterns: endpoint.routePatterns ?? [],
        wafPolicyId: endpoint.wafPolicyId ?? null,
        wafPolicyName: endpoint.wafPolicyName ?? null,
      }, {
        'x-globalstack-edge-route': `${endpoint.kind}/${endpoint.endpointName}`,
        ...(endpoint.wafPolicyName ? { 'x-globalstack-waf-policy': endpoint.wafPolicyName } : {}),
        ...(origin?.hostName ? { 'x-globalstack-origin-host': origin.hostName } : {}),
      });
    };
  }
}

export function createEdgeRouter(options = {}) {
  return new EdgeRouter(options);
}

export function createEdgeRouterServer(router = createEdgeRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
