import { BlockList, isIP } from 'node:net';
import { withoutTrailing } from './trim-run.mjs';

// Names under these domains resolve to addresses Azure assigns, so a third party
// cannot point one at a loopback listener. SECURITY.md lists the residual risk.
const azureDomains = [
  'azure.com',
  'azure.net',
  'windows.net',
  'microsoftonline.com',
  'microsoft.com',
  'azconfig.io',
  'azurecr.io',
  'azurewebsites.net',
  'azurestaticapps.net',
  'azure-api.net',
  'azure-devices.net',
  'azurefd.net',
  'azureedge.net',
  'azuresynapse.net',
  'azuredatabricks.net',
];

// Customers can point names here at addresses they choose (private AKS clusters
// publish VNet addresses), so only names the emulator registered are accepted.
const registeredOnlyDomains = ['azmk8s.io'];

const unspecifiedAddresses = new Set(['', '0.0.0.0', '::', '[::]']);

export function hostnameFromHeader(value) {
  const host = String(value ?? '').trim().toLowerCase();
  let name;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    name = end > 0 ? host.slice(1, end) : host;
  } else {
    const colons = host.split(':').length - 1;
    name = colons === 1 ? host.slice(0, host.indexOf(':')) : host;
  }
  return name.endsWith('.') ? name.slice(0, -1) : name;
}

// Each proxy adds its own value. The first is the one the client used.
const firstValue = value => String(value ?? '').split(',')[0].trim();

/** The protocol the client used according to a proxy, or undefined. */
export function forwardedProtocol(headers) {
  const protocol = firstValue(headers['x-forwarded-proto']).toLowerCase();
  return ['http', 'https'].includes(protocol) ? protocol : undefined;
}

/** The host the client used according to a proxy, or undefined. */
export function forwardedHost(headers) {
  return firstValue(headers['x-forwarded-host']) || undefined;
}

function parseAllowedEntries(values) {
  const exact = new Set();
  const suffixes = [];
  let any = false;
  for (const raw of values) {
    const entry = String(raw ?? '').trim().toLowerCase();
    if (unspecifiedAddresses.has(entry)) continue;
    if (entry === '*') {
      any = true;
    } else if (entry.startsWith('*.') || entry.startsWith('.')) {
      suffixes.push(entry.slice(entry.indexOf('.')));
    } else {
      exact.add(hostnameFromHeader(entry));
    }
  }
  return { exact, suffixes, any };
}

function matchesDomain(name, domain) {
  return name === domain || name.endsWith(`.${domain}`);
}

export function isAzureDomain(name) {
  return azureDomains.some(domain => matchesDomain(name, domain));
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
loopback.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

export function isLoopbackName(name) {
  if (matchesDomain(name, 'localhost')) return true;
  const family = isIP(name);
  return family !== 0 && loopback.check(name, family === 6 ? 'ipv6' : 'ipv4');
}

function hostOf(origin) {
  try {
    const url = new URL(origin);
    return { origin: url.origin.toLowerCase(), host: url.host.toLowerCase(), name: hostnameFromHeader(url.host) };
  } catch {
    return null;
  }
}

// Browsers attach Origin to cross-site requests. Pages on loopback, configured
// hosts or listed origins may call the emulator; other sites may not.
export function createOriginAllowlist({ env = process.env, allowedHosts = [] } = {}) {
  const { exact, suffixes, any } = parseAllowedEntries([
    ...String(env.GLOBALSTACK_ALLOWED_HOSTS ?? '').split(','),
    ...allowedHosts,
    env.GLOBALSTACK_HOST,
    env.GLOBALSTACK_ARM_HOST,
  ]);
  const origins = new Set(String(env.GLOBALSTACK_ALLOWED_ORIGINS ?? '').split(',')
    .map(value => withoutTrailing(value.trim().toLowerCase(), '/')).filter(Boolean));
  return function isAllowedOrigin(originHeader, hostHeader) {
    if (originHeader === undefined || any || origins.has('*')) return true;
    const parsed = hostOf(originHeader);
    if (!parsed || !parsed.name) return false;
    if (origins.has(parsed.origin)) return true;
    if (hostHeader !== undefined && parsed.host === String(hostHeader).trim().toLowerCase()) return true;
    if (isLoopbackName(parsed.name)) return true;
    return exact.has(parsed.name) || suffixes.some(suffix => parsed.name.endsWith(suffix));
  };
}

export function createHostAllowlist({ env = process.env, allowedHosts = [], isRegisteredHost = () => false } = {}) {
  const configured = String(env.GLOBALSTACK_ALLOWED_HOSTS ?? '').split(',');
  const { exact, suffixes, any } = parseAllowedEntries([
    ...configured,
    ...allowedHosts,
    env.GLOBALSTACK_HOST,
    env.GLOBALSTACK_ARM_HOST,
  ]);
  return function isAllowedHost(headerValue) {
    // Clients without a Host header (HTTP/1.0) are not browsers and cannot be rebound.
    if (headerValue === undefined || any) return true;
    const name = hostnameFromHeader(headerValue);
    if (!name) return false;
    // DNS rebinding needs a hostname; a literal address is never rebound.
    if (isIP(name)) return true;
    if (matchesDomain(name, 'localhost')) return true;
    if (exact.has(name)) return true;
    if (suffixes.some(suffix => name.endsWith(suffix))) return true;
    if (registeredOnlyDomains.some(domain => matchesDomain(name, domain))) return Boolean(isRegisteredHost(name));
    return isAzureDomain(name);
  };
}

export function rejectDisallowedHost(res) {
  res.explainError?.({ code: 'HostNotAllowed' });
  const body = JSON.stringify({
    error: {
      code: 'HostNotAllowed',
      message: 'GlobalStack rejected the request Host header. Loopback hosts, IP addresses and Azure service hostnames are accepted. Add other hostnames to GLOBALSTACK_ALLOWED_HOSTS (comma-separated).',
    },
  });
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.end(body);
}

export function rejectDisallowedOrigin(res) {
  res.explainError?.({ code: 'OriginNotAllowed' });
  const body = JSON.stringify({
    error: {
      code: 'OriginNotAllowed',
      message: 'GlobalStack rejected the request Origin header. Pages served from loopback hosts or hosts in GLOBALSTACK_ALLOWED_HOSTS are accepted. Add other origins to GLOBALSTACK_ALLOWED_ORIGINS (comma-separated).',
    },
  });
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.end(body);
}

const checkedHandlers = new WeakSet();

/** Checks Host and Origin before `handler` runs. `servesHost` accepts names the listener itself knows, such as registered custom domains. */
export function withHostAllowlist(handler, { servesHost = () => false, ...options } = {}) {
  const isAllowedHost = createHostAllowlist(options);
  const isAllowedOrigin = createOriginAllowlist(options);
  function hostCheckedHandler(req, res) {
    if (!isAllowedHost(req.headers.host) && !servesHost(req.headers.host)) return rejectDisallowedHost(res);
    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return rejectDisallowedOrigin(res);
    return handler.call(this, req, res);
  }
  checkedHandlers.add(hostCheckedHandler);
  return hostCheckedHandler;
}

/** Puts the check in front of a server's request handler unless the handler already has it. */
export function ensureHostAllowlist(server, options) {
  const [handler] = server.listeners('request');
  if (!handler || checkedHandlers.has(handler)) return;
  server.off('request', handler);
  server.on('request', withHostAllowlist(handler, options));
}
