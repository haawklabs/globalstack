import { BlockList, isIP } from 'node:net';
import { googleError, writeGoogleError } from '../errors/google-error.mjs';

// Only Google resolves names under this domain, so a third party cannot rebind one to a local listener.
const googleDomains = ['googleapis.com'];

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
loopback.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

function isLoopbackName(name) {
  if (matchesDomain(name, 'localhost')) return true;
  const family = isIP(name);
  return family !== 0 && loopback.check(name, family === 6 ? 'ipv6' : 'ipv4');
}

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

function matchesDomain(name, domain) {
  return name === domain || name.endsWith(`.${domain}`);
}

function parseAllowedEntries(values) {
  const exact = new Set();
  const suffixes = [];
  let any = false;
  for (const raw of values) {
    const entry = String(raw ?? '').trim().toLowerCase();
    if (unspecifiedAddresses.has(entry)) continue;
    if (entry === '*') any = true;
    else if (entry.startsWith('*.') || entry.startsWith('.')) suffixes.push(entry.slice(entry.indexOf('.')));
    else exact.add(hostnameFromHeader(entry));
  }
  return { exact, suffixes, any };
}

function createMatcher({ env, allowedHosts }) {
  const configured = String(env.GLOBALSTACK_ALLOWED_HOSTS ?? '').split(',');
  const { exact, suffixes, any } = parseAllowedEntries([...configured, ...allowedHosts]);
  return {
    any,
    configured: name => exact.has(name) || suffixes.some(suffix => name.endsWith(suffix)),
  };
}

export function createHostAllowlist({ env = process.env, allowedHosts = [] } = {}) {
  const matcher = createMatcher({ env, allowedHosts });
  return function isAllowedHost(headerValue) {
    if (headerValue === undefined || matcher.any) return true;
    const name = hostnameFromHeader(headerValue);
    if (!name) return false;
    if (isIP(name) || matchesDomain(name, 'localhost')) return true;
    if (matcher.configured(name)) return true;
    return googleDomains.some(domain => matchesDomain(name, domain));
  };
}

// Cloud Tasks dispatch targets: loopback and configured hosts only.
export function createTargetAllowlist({ env = process.env, allowedHosts = [] } = {}) {
  const matcher = createMatcher({ env, allowedHosts });
  return function isAllowedTarget(value) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (matcher.any) return true;
    const name = hostnameFromHeader(url.host);
    if (!name) return false;
    return isLoopbackName(name) || matcher.configured(name);
  };
}

// Browsers attach Origin to cross-site requests. Pages on loopback, configured
// hosts or listed origins may call the emulator; other sites may not.
export function createOriginAllowlist({ env = process.env, allowedHosts = [] } = {}) {
  const matcher = createMatcher({ env, allowedHosts });
  const origins = new Set(String(env.GLOBALSTACK_ALLOWED_ORIGINS ?? '').split(',')
    .map(value => value.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean));
  return function isAllowedOrigin(originHeader, hostHeader) {
    if (originHeader === undefined || matcher.any || origins.has('*')) return true;
    let url;
    try {
      url = new URL(originHeader);
    } catch {
      return false;
    }
    const name = hostnameFromHeader(url.host);
    if (!name) return false;
    if (origins.has(url.origin.toLowerCase())) return true;
    if (hostHeader !== undefined && url.host.toLowerCase() === String(hostHeader).trim().toLowerCase()) return true;
    return isLoopbackName(name) || matcher.configured(name);
  };
}

function reject(response, message) {
  response.setHeader('connection', 'close');
  writeGoogleError(response, googleError(403, 'PERMISSION_DENIED', message));
}

export function withHostAllowlist(handler, options = {}) {
  const isAllowedHost = createHostAllowlist(options);
  const isAllowedOrigin = createOriginAllowlist(options);
  return function hostCheckedHandler(request, response) {
    if (!isAllowedHost(request.headers.host)) {
      return reject(response, 'GlobalStack rejected the request Host header. Loopback hosts, IP addresses and googleapis.com hostnames are accepted. Add other hostnames to GLOBALSTACK_ALLOWED_HOSTS (comma-separated).');
    }
    if (!isAllowedOrigin(request.headers.origin, request.headers.host)) {
      return reject(response, 'GlobalStack rejected the request Origin header. Pages served from loopback hosts or hosts in GLOBALSTACK_ALLOWED_HOSTS are accepted. Add other origins to GLOBALSTACK_ALLOWED_ORIGINS (comma-separated).');
    }
    return handler.call(this, request, response);
  };
}
