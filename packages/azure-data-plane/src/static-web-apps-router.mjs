import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { crc32, inflateRawSync } from 'node:zlib';
import { capabilityById } from '../../core/src/azure-tier1-capabilities.mjs';
import { literalPartsMatch, wildcardLimits } from '../../core/src/wildcard-match.mjs';
import { createHostAllowlist, createOriginAllowlist, hostnameFromHeader, rejectDisallowedHost, rejectDisallowedOrigin } from '../../core/src/host-allowlist.mjs';
import {
  environmentHostname, planLimits, productionEnvironment, siteIdForToken, staticSiteUserId, staticSiteUsers,
} from '../../core/src/static-web-apps.mjs';
import { relayHead } from '../../core/src/relay-head.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

export const staticWebAppsDeployPath = '/_globalstack/staticsites/deploy';
const configFileName = 'staticwebapp.config.json';
const maxConfigBytes = 1024 * 1024;
const authCookie = 'StaticWebAppsAuthCookie';
const sessionLifetimeMs = 8 * 3600 * 1000;
const builtInProviders = ['aad', 'github', 'twitter'];
const overrideCodes = ['400', '401', '403', '404'];
const lower = value => String(value ?? '').toLowerCase();
// For route patterns, request paths and file names only. Final sigma is folded to the plain one, so a name compares the
// same way whatever follows it; resource ids and user keys keep the plain lower case the store uses.
const foldPath = value => lower(value).replaceAll('\u03c2', '\u03c3');

/** The decoded request path as rules, redirects, files and the API all read it, or null when it has a `.` or `..` segment. */
function canonicalPath(decoded) {
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some(segment => segment === '.' || segment === '..')) return null;
  return `/${segments.join('/')}${segments.length && decoded.endsWith('/') ? '/' : ''}`;
}

const encodedPath = path => path.split('/').map(encodeURIComponent).join('/');

/** `path` without the slashes at its end. Linear, unlike a pattern anchored at the end. */
function withoutTrailingSlashes(path) {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);

const mimeTypes = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  map: 'application/json', txt: 'text/plain', xml: 'application/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm', pdf: 'application/pdf', webmanifest: 'application/manifest+json',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', csv: 'text/csv', md: 'text/markdown',
};

const statusTitles = { 400: 'Bad request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found', 405: 'Method not allowed' };

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

class DeploymentError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// Reads a zip archive (stored or deflated entries) into a map of relative paths to contents.
export function readZip(buffer, { maxBytes }) {
  const fail = message => { throw new DeploymentError(400, 'InvalidZipArchive', message); };
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
  }
  if (end < 0) fail('The upload is not a zip archive.');
  const count = buffer.readUInt16LE(end + 10);
  let pointer = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || pointer === 0xffffffff) fail('Zip64 archives are not supported.');
  const files = new Map();
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (pointer + 46 > buffer.length || buffer.readUInt32LE(pointer) !== 0x02014b50) fail('The zip central directory is corrupt.');
    const flags = buffer.readUInt16LE(pointer + 8), method = buffer.readUInt16LE(pointer + 10), crc = buffer.readUInt32LE(pointer + 16);
    const compressed = buffer.readUInt32LE(pointer + 20), size = buffer.readUInt32LE(pointer + 24);
    const nameLength = buffer.readUInt16LE(pointer + 28), extraLength = buffer.readUInt16LE(pointer + 30), commentLength = buffer.readUInt16LE(pointer + 32);
    const local = buffer.readUInt32LE(pointer + 42);
    const name = buffer.subarray(pointer + 46, pointer + 46 + nameLength).toString('utf8').replace(/\\/g, '/');
    pointer += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (flags & 1) fail(`The entry '${name}' is encrypted.`);
    const segments = name.split('/').filter(segment => segment && segment !== '.');
    if (name.startsWith('/') || segments.includes('..') || !segments.length) fail(`The entry '${name}' has an unsafe path.`);
    total += size;
    if (total > maxBytes) throw new DeploymentError(413, 'AppSizeLimitExceeded', `The app content exceeds the plan limit of ${maxBytes} bytes.`);
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) fail(`The entry '${name}' has no local header.`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + compressed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }); } catch { fail(`The entry '${name}' could not be inflated.`); }
    } else fail(`The entry '${name}' uses unsupported compression method ${method}.`);
    if (data.length !== size || crc32(data) !== crc) fail(`The entry '${name}' failed its integrity check.`);
    files.set(segments.join('/'), data);
  }
  return files;
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stringMap = value => value === undefined || isPlainObject(value) && Object.values(value).every(item => typeof item === 'string');

// Validates the subset of staticwebapp.config.json that the local host enforces.
export function validateStaticWebAppConfig(config) {
  const problems = [];
  if (!isPlainObject(config)) return ['The configuration must be a JSON object.'];
  if (config.routes !== undefined && !Array.isArray(config.routes)) problems.push('routes must be an array.');
  if (Array.isArray(config.routes) && config.routes.length > wildcardLimits.patterns) problems.push(`routes has more than the ${wildcardLimits.patterns} entries GlobalStack accepts.`);
  for (const [index, rule] of (Array.isArray(config.routes) ? config.routes : []).entries()) {
    const at = `routes[${index}]`;
    if (!isPlainObject(rule) || typeof rule.route !== 'string' || !rule.route.startsWith('/')) { problems.push(`${at}.route must be a path starting with /.`); continue; }
    const routeFault = routeProblem(rule.route);
    if (routeFault) problems.push(`${at}.route ${routeFault}`);
    if (rule.redirect !== undefined && rule.rewrite !== undefined) problems.push(`${at} cannot set both redirect and rewrite.`);
    if (rule.rewrite !== undefined && (typeof rule.rewrite !== 'string' || !rule.rewrite.startsWith('/'))) problems.push(`${at}.rewrite must be a path starting with /.`);
    if (rule.redirect !== undefined && typeof rule.redirect !== 'string') problems.push(`${at}.redirect must be a string.`);
    if (rule.statusCode !== undefined && !(Number.isInteger(Number(rule.statusCode)) && Number(rule.statusCode) >= 200 && Number(rule.statusCode) <= 599)) problems.push(`${at}.statusCode is not a valid status code.`);
    if (rule.redirect !== undefined && rule.statusCode !== undefined && ![301, 302, 307, 308].includes(Number(rule.statusCode))) problems.push(`${at}.statusCode must be 301, 302, 307 or 308 for a redirect.`);
    if (rule.allowedRoles !== undefined && !(Array.isArray(rule.allowedRoles) && rule.allowedRoles.every(role => typeof role === 'string'))) problems.push(`${at}.allowedRoles must be an array of strings.`);
    if (rule.methods !== undefined && !(Array.isArray(rule.methods) && rule.methods.every(method => typeof method === 'string'))) problems.push(`${at}.methods must be an array of strings.`);
    if (!stringMap(rule.headers)) problems.push(`${at}.headers must map names to string values.`);
  }
  const fallback = config.navigationFallback;
  if (fallback !== undefined && !(isPlainObject(fallback) && typeof fallback.rewrite === 'string' && fallback.rewrite.startsWith('/')
    && (fallback.exclude === undefined || Array.isArray(fallback.exclude) && fallback.exclude.every(item => typeof item === 'string')))) {
    problems.push('navigationFallback needs a rewrite path and an optional exclude array.');
  } else if (fallback?.exclude) {
    if (fallback.exclude.length > wildcardLimits.patterns) problems.push(`navigationFallback.exclude has more than the ${wildcardLimits.patterns} entries GlobalStack accepts.`);
    for (const [index, pattern] of fallback.exclude.entries()) {
      const excludeFault = routeProblem(pattern);
      if (excludeFault) problems.push(`navigationFallback.exclude[${index}] ${excludeFault}`);
    }
  }
  if (config.responseOverrides !== undefined) {
    if (!isPlainObject(config.responseOverrides)) problems.push('responseOverrides must be an object.');
    else for (const [code, override] of Object.entries(config.responseOverrides)) {
      if (!overrideCodes.includes(code)) problems.push(`responseOverrides supports ${overrideCodes.join(', ')}; '${code}' is not supported.`);
      else if (!isPlainObject(override) || override.rewrite !== undefined && override.redirect !== undefined) problems.push(`responseOverrides.${code} must set rewrite or redirect, not both.`);
    }
  }
  if (!stringMap(config.globalHeaders)) problems.push('globalHeaders must map names to string values.');
  if (!stringMap(config.mimeTypes)) problems.push('mimeTypes must map extensions to string values.');
  if (config.trailingSlash !== undefined && !['always', 'never', 'auto'].includes(config.trailingSlash)) problems.push('trailingSlash must be always, never or auto.');
  const runtime = config.platform?.apiRuntime;
  if (runtime !== undefined && !/^(node:\d+|dotnet:\d+\.0|dotnet-isolated:\d+\.0|python:3\.\d+)$/.test(runtime)) problems.push(`platform.apiRuntime '${runtime}' is not a supported runtime.`);
  return problems;
}

// How many patterns one route may stand for once its {a,b} groups are written out. GlobalStack's limit, not Azure's.
const maxAlternatives = 16;

/**
 * The patterns a route stands for once each {a,b} group is written out, or null when there are more than the bound.
 * Each is the list of literal parts between its wildcards. Text inside a group is literal, a star included, and the
 * first closing brace ends a group.
 */
function expandRoute(key) {
  let patterns = [['']];
  for (let index = 0; index < key.length; index++) {
    if (key[index] === '*') { for (const parts of patterns) parts.push(''); continue; }
    const close = key[index] === '{' ? key.indexOf('}', index) : -1;
    const options = close > index ? key.slice(index + 1, close).split(',') : [key[index]];
    if (close > index) index = close;
    if (patterns.length * options.length > maxAlternatives) return null;
    patterns = patterns.flatMap(parts => options.map(option => [...parts.slice(0, -1), parts.at(-1) + option]));
  }
  return patterns;
}

/** Why a route pattern is outside what the local host matches, or null. */
function routeProblem(pattern) {
  // Measured as matched: lower-casing can lengthen a pattern.
  if (foldPath(pattern).length > wildcardLimits.length) return `is longer than the ${wildcardLimits.length} characters GlobalStack accepts.`;
  if (pattern.includes('*') && !expandRoute(foldPath(pattern))) return `has more than the ${maxAlternatives} alternatives GlobalStack accepts.`;
  return null;
}

// Route patterns are case-insensitive and * matches any characters. {a,b} matches a listed alternative only in a pattern with a
// wildcard other than a single closing /*; anywhere else the braces are literal.
export function routeMatches(pattern, path) {
  const folded = foldPath(pattern), candidate = foldPath(path);
  if (folded.length > wildcardLimits.length) return false;
  // A request path has its repeated slashes collapsed before it gets here, so the pattern is read the same way.
  const key = folded.replace(/\/{2,}/g, '/');
  if (!key.includes('*')) {
    const bare = withoutTrailingSlashes(key);
    return candidate === bare || candidate === `${bare}/`;
  }
  if (key.endsWith('/*') && !key.slice(0, -2).includes('*')) {
    const prefix = key.slice(0, -2);
    return candidate === prefix || candidate.startsWith(`${prefix}/`);
  }
  return (expandRoute(key) ?? []).some(parts => literalPartsMatch(parts, candidate));
}

function defaultPage(status) {
  const title = statusTitles[status] ?? 'Error';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Azure Static Web Apps - ${status}: ${title}</title></head>`
    + `<body><h1>${status}: ${title}</h1><p>This page is served by the GlobalStack Static Web Apps emulator.</p></body></html>`;
}

const placeholderPage = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Azure Static Web Apps</title></head>'
  + '<body><h1>Your Azure Static Web App is live and waiting for your content</h1></body></html>';

function loginPage(provider, redirect) {
  const escape = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Sign in with ${escape(provider)}</title></head><body>`
    + `<h1>Local sign in (${escape(provider)})</h1><p>GlobalStack does not contact the identity provider. Enter the user name to sign in as; roles come from invitations.</p>`
    + `<form method="post"><input type="hidden" name="post_login_redirect_uri" value="${escape(redirect)}">`
    + '<label>User name <input name="userDetails" required maxlength="256" autofocus></label> <button type="submit">Sign in</button></form></body></html>';
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new DeploymentError(413, 'RequestTooLarge', `The request body exceeds ${limit} bytes.`)); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function safeRedirect(value, host, fallback = '/') {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    // A path is resolved as a browser would, which drops tabs and line breaks and reads a backslash as a slash.
    if (value.startsWith('/')) return !value.startsWith('//') && new URL(value, 'http://site.invalid').host === 'site.invalid' ? value : fallback;
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && lower(url.host) === lower(host) ? value : fallback;
  } catch { return fallback; }
}

export function createStaticWebAppsRouter({ store, functionsOrigin = null, apiOrigin = null }) {
  const contents = new Map();
  const sessions = new Map();
  const resolveOrigin = value => typeof value === 'function' ? value() : value;
  const isSite = resource => lower(resource?.type) === 'microsoft.web/staticsites';

  function sites() {
    return [...store.resources.values()].filter(isSite);
  }

  function builds(site) {
    const prefix = `${lower(site.id)}/builds/`;
    return [...store.resources.values()].filter(resource => lower(resource.type) === 'microsoft.web/staticsites/builds'
      && lower(resource.id).startsWith(prefix));
  }

  function resolveHost(hostHeader) {
    let name = hostnameFromHeader(hostHeader);
    if (name.endsWith('.localhost')) name = name.slice(0, -'.localhost'.length);
    if (!name) return null;
    for (const site of sites()) {
      if (lower(site.properties?.defaultHostname) === name || (site.properties?.customDomains ?? []).includes(name)) {
        return { site, environment: productionEnvironment };
      }
      const build = builds(site).find(item => item.name.split('/').at(-1) !== productionEnvironment && lower(item.properties?.hostname) === name);
      if (build) return { site, environment: build.name.split('/').at(-1) };
    }
    return null;
  }

  function recordBuild(site, environment, { branch, title }) {
    const route = { subscriptionId: site.id.split('/')[2], resourceGroupName: site.resourceGroupName ?? site.id.split('/')[4],
      providerNamespace: 'Microsoft.Web', typePath: `staticSites/${site.name}/builds/${environment}` };
    const existing = store.getResource(route);
    const now = new Date().toISOString();
    store.putResource({ ...route, apiVersion: '2023-12-01', capability: capabilityById('static-web-apps'), body: { location: site.location, properties: {
      buildId: environment, sourceBranch: branch ?? existing?.properties?.sourceBranch ?? null,
      pullRequestTitle: title ?? existing?.properties?.pullRequestTitle ?? null, hostname: environmentHostname(site, environment),
      createdTimeUtc: existing?.properties?.createdTimeUtc ?? now, lastUpdatedOn: now, status: 'Ready',
      linkedBackends: existing?.properties?.linkedBackends ?? [], userProvidedFunctionApps: existing?.properties?.userProvidedFunctionApps ?? [],
    } } });
    return store.getResource(route);
  }

  async function deploy(req, res) {
    const header = String(req.headers['x-ms-deployment-token'] ?? req.headers.authorization ?? '').replace(/^bearer\s+/i, '').trim();
    const siteId = siteIdForToken(store, header);
    const site = siteId && store.resources.get(siteId);
    if (!isSite(site)) return sendJson(res, 401, { error: { code: 'Unauthorized', message: 'The deployment token is not valid for any static site.' } });
    const url = new URL(req.url, 'http://localhost');
    const requested = lower(url.searchParams.get('environment') ?? 'production');
    const environment = ['', 'production', productionEnvironment].includes(requested) ? productionEnvironment : requested;
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(environment)) {
      return sendJson(res, 400, { error: { code: 'InvalidEnvironmentName', message: 'Environment names use letters, digits and hyphens.' } });
    }
    const limits = planLimits(site);
    if (environment !== productionEnvironment) {
      if (site.properties.stagingEnvironmentPolicy === 'Disabled') {
        return sendJson(res, 400, { error: { code: 'StagingEnvironmentsDisabled', message: 'Preview environments are disabled for this static site.' } });
      }
      const previews = builds(site).map(item => item.name.split('/').at(-1)).filter(name => name !== productionEnvironment);
      if (!previews.includes(environment) && previews.length >= limits.stagingEnvironments) {
        return sendJson(res, 400, { error: { code: 'StagingEnvironmentLimitReached',
          message: `The ${site.sku?.name} plan allows at most ${limits.stagingEnvironments} preview environments.` } });
      }
    }
    try {
      const files = readZip(await readBody(req, limits.appSizeBytes), { maxBytes: limits.appSizeBytes });
      const configPath = [...files.keys()].filter(path => lower(path.split('/').at(-1)) === configFileName)
        .sort((left, right) => left.split('/').length - right.split('/').length)[0];
      let config = {};
      if (configPath) {
        if (files.get(configPath).length > maxConfigBytes) throw new DeploymentError(400, 'InvalidConfiguration', `${configFileName} is larger than ${maxConfigBytes} bytes.`);
        try { config = parseBoundedJson(files.get(configPath).toString('utf8').replace(/^﻿/, '')); } catch {
          throw new DeploymentError(400, 'InvalidConfiguration', `${configFileName} is not valid JSON.`);
        }
        const problems = validateStaticWebAppConfig(config);
        if (problems.length) throw new DeploymentError(400, 'InvalidConfiguration', problems.join(' '));
        files.delete(configPath);
      }
      const entries = new Map([...files].map(([path, data]) => [path, { path, data, etag: `"${createHash('sha1').update(data).digest('hex')}"` }]));
      const content = { files: entries, folded: new Map([...entries.keys()].map(path => [foldPath(path), path])), config, deployedAt: new Date().toISOString() };
      const build = recordBuild(site, environment, { branch: url.searchParams.get('branch'), title: url.searchParams.get('pullRequestTitle') });
      if (!contents.has(lower(site.id))) contents.set(lower(site.id), new Map());
      contents.get(lower(site.id)).set(environment, content);
      return sendJson(res, 200, { status: 'Succeeded', environment, hostname: build.properties.hostname, fileCount: entries.size,
        apiRuntime: config.platform?.apiRuntime ?? null, deployedAt: content.deployedAt });
    } catch (error) {
      if (!(error instanceof DeploymentError)) throw error;
      return sendJson(res, error.status, { error: { code: error.code, message: error.message } }, { connection: 'close' });
    }
  }

  function principalFor(req, site) {
    const id = parseCookies(req.headers.cookie)[authCookie];
    const session = id && sessions.get(id);
    if (!session || session.siteId !== lower(site.id)) return null;
    if (session.expires < Date.now()) { sessions.delete(id); return null; }
    return session.principal;
  }

  const rolesOf = principal => principal ? principal.userRoles.map(lower) : ['anonymous'];

  function findFile(content, path) {
    const key = path.replace(/^\/+/, '');
    const exact = content.files.get(key);
    if (exact) return exact;
    const folded = content.folded.get(foldPath(key));
    return folded ? content.files.get(folded) : null;
  }

  function resolveStatic(content, path, trailingSlash) {
    const rel = path.replace(/^\/+/, '');
    const candidates = rel === '' || rel.endsWith('/')
      ? [`${rel}index.html`, ...(trailingSlash && rel ? [`${rel.slice(0, -1)}.html`] : [])]
      : [rel, `${rel}/index.html`, ...(trailingSlash ? [`${rel}.html`] : [])];
    for (const candidate of candidates) {
      const file = findFile(content, candidate);
      if (file) return file;
    }
    return null;
  }

  function contentType(config, path) {
    const extension = lower(path.split('/').at(-1).split('.').slice(1).at(-1) ?? '');
    const mapped = Object.entries(config.mimeTypes ?? {}).find(([key]) => lower(key.replace(/^\./, '')) === extension);
    if (mapped) return mapped[1];
    const type = mimeTypes[extension] ?? 'application/octet-stream';
    return type.startsWith('text/') || type === 'application/json' ? `${type}; charset=utf-8` : type;
  }

  function finish(ctx, status, headers, body = '') {
    const { res, req } = ctx;
    const merged = { ...headers, ...ctx.config.globalHeaders, ...ctx.routeHeaders };
    if (body && merged['content-length'] === undefined) merged['content-length'] = Buffer.byteLength(body);
    res.writeHead(status, merged);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function redirect(ctx, location, status) {
    finish(ctx, status, { location, 'content-length': 0 });
  }

  function serveFile(ctx, file, status = 200) {
    const headers = { 'content-type': contentType(ctx.config, file.path), etag: file.etag };
    if (status === 200 && ctx.req.headers['if-none-match'] === file.etag) return finish(ctx, 304, { etag: file.etag });
    finish(ctx, status, headers, file.data);
  }

  function respondStatus(ctx, status) {
    const override = ctx.config.responseOverrides?.[String(status)];
    if (override) {
      const code = override.statusCode !== undefined ? Number(override.statusCode) : null;
      if (override.redirect) return redirect(ctx, override.redirect, code ?? 302);
      if (override.rewrite) {
        const file = ctx.content && resolveStatic(ctx.content, override.rewrite, ctx.config.trailingSlash);
        if (file) return serveFile(ctx, file, code ?? status);
      }
      if (code) status = code;
    }
    finish(ctx, status, { 'content-type': 'text/html; charset=utf-8' }, defaultPage(status));
  }

  function backendFor(ctx) {
    const scopes = ctx.environment === productionEnvironment ? [ctx.site.id] : [`${ctx.site.id}/builds/${ctx.environment}`, ctx.site.id];
    for (const scope of scopes) {
      const owner = [...store.resources.values()].find(resource => lower(resource.id) === lower(scope));
      const entries = [...(owner?.properties?.linkedBackends ?? []).map(item => item.backendResourceId),
        ...(owner?.properties?.userProvidedFunctionApps ?? []).map(item => item.properties?.functionAppResourceId)].filter(Boolean);
      if (entries.length) return { resourceId: entries[0] };
    }
    const local = resolveOrigin(apiOrigin);
    return local ? { origin: local } : null;
  }

  function forwardApi(ctx, path) {
    const backend = backendFor(ctx);
    if (!backend) return respondStatus(ctx, 404);
    let origin = backend.origin, host = null;
    if (backend.resourceId) {
      const target = store.resources.get(lower(backend.resourceId));
      if (lower(target?.type) !== 'microsoft.web/sites') {
        return finish(ctx, 502, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ error: { code: 'LinkedBackendUnavailable',
          message: target ? `Linked backends of type ${target.type} are not forwarded by the local host.` : 'The linked backend no longer exists.' } }));
      }
      origin = resolveOrigin(functionsOrigin);
      host = target.properties.defaultHostName;
      if (!origin) return finish(ctx, 502, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ error: { code: 'LinkedBackendUnavailable', message: 'No local Functions listener is configured.' } }));
    }
    const target = new URL(origin);
    const headers = {};
    for (const [name, value] of Object.entries(ctx.req.headers)) {
      if (!hopByHop.has(name) && !name.startsWith('x-ms-client-principal')) headers[name] = value;
    }
    headers.host = host ?? target.host;
    headers['x-forwarded-host'] = ctx.req.headers.host;
    headers['x-forwarded-proto'] = ctx.req.socket.encrypted ? 'https' : 'http';
    headers['x-ms-original-url'] = `${headers['x-forwarded-proto']}://${ctx.req.headers.host}${ctx.req.url}`;
    if (ctx.principal) {
      const { identityProvider, userId, userDetails, userRoles, claims } = ctx.principal;
      headers['x-ms-client-principal'] = Buffer.from(JSON.stringify({ identityProvider, userId, userDetails, userRoles, claims })).toString('base64');
    }
    const query = ctx.url.search;
    const upstream = (target.protocol === 'https:' ? httpsRequest : httpRequest)({
      protocol: target.protocol, hostname: target.hostname, port: target.port, method: ctx.req.method,
      path: `${target.pathname.replace(/\/$/, '')}${path.split('/').map(encodeURIComponent).join('/')}${query}`, headers, timeout: 230000,
    }, response => {
      const responseHeaders = {};
      for (const [name, value] of Object.entries(response.headers)) if (!hopByHop.has(name) || name === 'transfer-encoding') responseHeaders[name] = value;
      if (!relayHead(ctx.res, response.statusCode, { ...responseHeaders, ...ctx.config.globalHeaders, ...ctx.routeHeaders })) {
        response.destroy();
        return finish(ctx, 502, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ error: { code: 'BackendResponseInvalid', message: 'The API backend answered with a status or headers that cannot be relayed.' } }));
      }
      response.pipe(ctx.res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => {
      if (!ctx.res.headersSent) finish(ctx, 502, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ error: { code: 'BackendUnavailable', message: 'The API backend could not be reached.' } }));
      else ctx.res.destroy();
    });
    ctx.req.pipe(upstream);
  }

  function providerAllowed(ctx, provider) {
    const custom = Object.keys(ctx.config.auth?.identityProviders?.customOpenIdConnectProviders ?? {}).map(lower);
    return builtInProviders.includes(provider) || custom.includes(provider);
  }

  async function handleAuth(ctx, path) {
    const { req, url } = ctx;
    const segments = path.split('/').filter(Boolean);
    const action = lower(segments[1]);
    if (action === 'me' && segments.length === 2) {
      return finish(ctx, 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify({ clientPrincipal: ctx.principal }));
    }
    if ((action === 'logout' && segments.length === 2) || (action === 'purge' && segments.length === 3)) {
      const id = parseCookies(req.headers.cookie)[authCookie];
      if (id) sessions.delete(id);
      const target = safeRedirect(url.searchParams.get('post_logout_redirect_uri'), req.headers.host);
      return finish(ctx, 302, { location: target, 'set-cookie': `${authCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, 'content-length': 0 });
    }
    if (action === 'login' && segments.length === 3) {
      const provider = lower(segments[2]);
      if (!providerAllowed(ctx, provider)) return respondStatus(ctx, 404);
      const referrer = () => safeRedirect(req.headers.referer, req.headers.host);
      if (req.method === 'GET' || req.method === 'HEAD') {
        const requested = url.searchParams.get('post_login_redirect_uri');
        const target = requested === '.referrer' ? referrer() : safeRedirect(requested, req.headers.host);
        return finish(ctx, 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, loginPage(provider, target));
      }
      if (req.method !== 'POST') return respondStatus(ctx, 405);
      const form = new URLSearchParams((await readBody(req, 16 * 1024)).toString('utf8'));
      const userDetails = String(form.get('userDetails') ?? '').trim();
      if (!userDetails || userDetails.length > 256) return respondStatus(ctx, 400);
      const invited = staticSiteUsers(store, ctx.site.id).get(`${provider}/${lower(userDetails)}`);
      const principal = { identityProvider: provider, userId: staticSiteUserId(ctx.site.id, provider, userDetails), userDetails,
        userRoles: ['anonymous', 'authenticated', ...(invited?.roles ?? [])], claims: [] };
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, { siteId: lower(ctx.site.id), principal, expires: Date.now() + sessionLifetimeMs });
      return finish(ctx, 302, { location: safeRedirect(form.get('post_login_redirect_uri'), req.headers.host),
        'set-cookie': `${authCookie}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetimeMs / 1000}`, 'content-length': 0 });
    }
    return respondStatus(ctx, 404);
  }

  function trailingSlashRedirect(ctx, path) {
    const mode = ctx.config.trailingSlash;
    if (!mode || path === '/' || !['GET', 'HEAD'].includes(ctx.req.method)) return null;
    const last = path.split('/').at(-1);
    const withQuery = target => `${encodedPath(target)}${ctx.url.search}`;
    if (mode === 'always' && !path.endsWith('/') && !last.includes('.')) return withQuery(`${path}/`);
    if (mode === 'never' && path.endsWith('/')) return withQuery(withoutTrailingSlashes(path));
    if (mode === 'auto') {
      const rel = path.replace(/^\/+/, '');
      if (!path.endsWith('/') && !findFile(ctx.content, rel) && findFile(ctx.content, `${rel}/index.html`)) return withQuery(`${path}/`);
      if (path.endsWith('/') && !findFile(ctx.content, `${rel}index.html`) && findFile(ctx.content, `${rel.slice(0, -1)}.html`)) return withQuery(withoutTrailingSlashes(path));
    }
    return null;
  }

  async function serveSite(ctx) {
    const { req } = ctx;
    let path;
    try { path = canonicalPath(decodeURIComponent(ctx.url.pathname)); } catch { return respondStatus(ctx, 400); }
    if (path === null || path.includes('\0')) return respondStatus(ctx, 400);
    for (const name of Object.keys(req.headers)) if (name.startsWith('x-ms-client-principal')) delete req.headers[name];
    ctx.principal = principalFor(req, ctx.site);
    const rule = (ctx.config.routes ?? []).find(item => routeMatches(item.route, path)
      && (!item.methods || item.methods.some(method => method.toUpperCase() === req.method)));
    let rewritten = null;
    if (rule) {
      ctx.routeHeaders = rule.headers ?? {};
      if (rule.allowedRoles?.length) {
        const roles = rolesOf(ctx.principal);
        if (!rule.allowedRoles.some(role => roles.includes(lower(role)))) return respondStatus(ctx, ctx.principal ? 403 : 401);
      }
      const status = rule.statusCode !== undefined ? Number(rule.statusCode) : null;
      if (rule.redirect) return redirect(ctx, rule.redirect, status ?? 302);
      if (rule.rewrite) rewritten = rule.rewrite.split('?')[0];
      else if (status) return status >= 400 ? respondStatus(ctx, status) : finish(ctx, status, { 'content-type': 'text/html; charset=utf-8' }, '');
    }
    const target = rewritten ?? path;
    if (/^\/\.auth(\/|$)/i.test(path)) return handleAuth(ctx, path);
    if (/^\/api(\/|$)/i.test(target)) return forwardApi(ctx, target);
    if (!ctx.content) return finish(ctx, 200, { 'content-type': 'text/html; charset=utf-8' }, placeholderPage);
    if (!['GET', 'HEAD'].includes(req.method)) return respondStatus(ctx, 405);
    if (!rewritten) {
      const location = trailingSlashRedirect(ctx, path);
      if (location) return redirect(ctx, location, 301);
    }
    const file = resolveStatic(ctx.content, target, ctx.config.trailingSlash);
    const status = rule?.statusCode !== undefined && rewritten ? Number(rule.statusCode) : 200;
    if (file) return serveFile(ctx, file, status);
    const fallback = ctx.config.navigationFallback;
    if (fallback && !rewritten && !(fallback.exclude ?? []).some(pattern => routeMatches(pattern, path))) {
      const page = resolveStatic(ctx.content, fallback.rewrite, ctx.config.trailingSlash);
      if (page) return serveFile(ctx, page);
    }
    return respondStatus(ctx, 404);
  }

  return {
    knowsHost(name) { return Boolean(resolveHost(name)); },
    remove(resource) {
      const id = lower(resource?.id);
      if (!id) return;
      if (isSite(resource)) {
        contents.delete(id);
        for (const [key, session] of sessions) if (session.siteId === id) sessions.delete(key);
        return;
      }
      const match = /^(.*\/staticsites\/[^/]+)\/builds\/([^/]+)$/.exec(id);
      if (match) contents.get(match[1])?.delete(match[2]);
    },
    handler() {
      return async (req, res) => {
        try {
          const url = new URL(req.url, 'http://localhost');
          const resolved = resolveHost(req.headers.host);
          if (!resolved) {
            if (url.pathname === staticWebAppsDeployPath && req.method === 'POST') return await deploy(req, res);
            return sendJson(res, 404, { error: { code: 'StaticSiteNotFound', message: 'No static site serves this host name.' } });
          }
          const content = contents.get(lower(resolved.site.id))?.get(resolved.environment) ?? null;
          const ctx = { req, res, url, ...resolved, content, config: content?.config ?? {}, routeHeaders: {}, principal: null };
          return await serveSite(ctx);
        } catch {
          if (!res.headersSent) sendJson(res, 500, { error: { code: 'StaticWebAppsRequestFailed', message: 'The local Static Web Apps host could not complete the request.' } });
          else res.destroy();
        }
      };
    },
  };
}

// Custom domains a site registered are accepted in addition to the default host allowlist.
export function createStaticWebAppsServer(router, options = {}) {
  const isAllowedHost = createHostAllowlist(options);
  const isAllowedOrigin = createOriginAllowlist(options);
  const handler = router.handler();
  return createServer((req, res) => {
    if (!isAllowedHost(req.headers.host) && !router.knowsHost(req.headers.host)) return rejectDisallowedHost(res);
    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return rejectDisallowedOrigin(res);
    return handler(req, res);
  });
}
