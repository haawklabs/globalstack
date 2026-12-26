import { randomUUID, timingSafeEqual } from 'node:crypto';
import { appServicePublishingCredentials, describeWebApp, webAppHostNames } from '../../core/src/app-service-sites.mjs';
import { forwardNativeFunction } from './native-functions-worker.mjs';
import { readZipEntries, ZipArchiveError } from './zip-archive.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';

const lower = value => String(value ?? '').toLowerCase();
const nowIso = () => new Date().toISOString();
function same(left, right) {
  const a = Buffer.from(String(left)), b = Buffer.from(String(right)), size = Math.max(a.length, b.length, 1);
  const padded = value => Buffer.concat([value, Buffer.alloc(size - value.length)]);
  return timingSafeEqual(padded(a), padded(b)) && a.length === b.length;
}

class PayloadTooLarge extends Error {}

async function readRaw(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new PayloadTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { ...(payload ? { 'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8' } : {}),
    'content-length': Buffer.byteLength(payload), ...headers });
  res.end(payload);
}
const error = (res, status, code, message, headers) => send(res, status, { error: { code, message } }, headers);

const placeholder = host => `<!doctype html><html><head><title>Microsoft Azure App Service - Welcome</title></head><body><h1>Your web app is running and waiting for your content</h1><p>${host}</p></body></html>`;
const stoppedPage = '<!doctype html><html><head><title>Web App - Unavailable</title></head><body><h1>Error 403 - This web app is stopped.</h1></body></html>';

/**
 * Hostname routing, Kudu-style SCM deployment and content storage for App Service web apps and slots.
 * Site records are read live from the resource store, so ARM changes such as stop or httpsOnly apply at once.
 */
export class AppServiceRouter {
  constructor({ store = null, authorize = null, onDeployment = () => {}, enforceHttpsOnly = true, isHttps = req => Boolean(req.socket?.encrypted),
    verifyScmBearer = token => token === 'globalstack-local-token', maxPackageBytes = 256 * 1024 * 1024, timeoutMs } = {}) {
    Object.assign(this, { store, authorize, onDeployment, enforceHttpsOnly, isHttps, verifyScmBearer, maxPackageBytes, timeoutMs });
    this.nativeWorkers = new Map();
    this.sites = new Map();
    this.hosts = new Map();
  }

  register(resource) {
    const id = lower(resource.id), names = webAppHostNames(resource);
    const entry = this.sites.get(id) ?? { id: resource.id, deployments: [], content: null };
    for (const [host, owner] of this.hosts) if (owner.id === id) this.hosts.delete(host);
    entry.resource = structuredClone(resource);
    this.sites.set(id, entry);
    if (names) {
      this.hosts.set(names.host, { id, scm: false });
      this.hosts.set(names.scmHost, { id, scm: true });
    }
  }

  unregister(id) {
    const key = lower(id);
    this.sites.delete(key);
    for (const [host, owner] of this.hosts) if (owner.id === key) this.hosts.delete(host);
  }

  slotsOf(siteId) {
    const prefix = `${lower(siteId)}/slots/`;
    return [...this.sites.keys()].filter(id => id.startsWith(prefix));
  }

  has(id) { return this.sites.has(lower(id)); }

  resource(id) {
    const key = lower(id);
    return this.store?.resources.get(key) ?? this.sites.get(key)?.resource ?? null;
  }

  activeContent(id) { return this.sites.get(lower(id))?.content ?? null; }
  deployments(id) { return this.sites.get(lower(id))?.deployments ?? []; }

  // Deployed content and its history move with the swap; hostnames and slot-sticky state do not.
  swapContent(sourceId, targetId) {
    const source = this.sites.get(lower(sourceId)), target = this.sites.get(lower(targetId));
    if (!source || !target) return false;
    [source.content, target.content] = [target.content, source.content];
    [source.deployments, target.deployments] = [target.deployments, source.deployments];
    return true;
  }

  handles(host) { return this.hosts.has(lower(String(host ?? '').split(':')[0])); }

  route(host) {
    const owner = this.hosts.get(lower(String(host ?? '').split(':')[0]));
    const entry = owner && this.sites.get(owner.id);
    return entry ? { entry, scm: owner.scm } : null;
  }

  scmAuthorized(resource, req) {
    const header = String(req.headers.authorization ?? '');
    const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (bearer) return Boolean(this.verifyScmBearer(bearer, resource));
    const basic = /^Basic\s+(\S+)$/i.exec(header)?.[1];
    if (!basic) return false;
    const decoded = Buffer.from(basic, 'base64').toString('utf8'), split = decoded.indexOf(':');
    if (split < 0) return false;
    const expected = appServicePublishingCredentials(resource);
    return same(decoded.slice(0, split), expected.publishingUserName) && same(decoded.slice(split + 1), expected.publishingPassword);
  }

  recordDeployment(entry, resource, { files, deployer, scmHost, message }) {
    const time = nowIso(), id = randomUUID().replaceAll('-', '');
    for (const item of entry.deployments) item.active = false;
    const base = `https://${scmHost}/api/deployments/${id}`;
    const deployment = { id, status: 4, status_text: '', author_email: 'N/A', author: 'N/A', deployer, message,
      progress: '', received_time: time, start_time: time, end_time: time, last_success_end_time: time, complete: true, active: true,
      is_temp: false, is_readonly: true, url: base, log_url: `${base}/log`, site_name: String(resource.name).split('/')[0],
      log: [{ log_time: time, id: randomUUID(), message: `Deployment successful. ${files.size} files stored.`, type: 0, details_url: null }] };
    entry.deployments.unshift(deployment);
    entry.deployments.length = Math.min(entry.deployments.length, 20);
    entry.content = { deploymentId: id, files };
    return deployment;
  }

  async handleScm(req, res, entry, resource, url) {
    const names = webAppHostNames(resource) ?? { scmHost: String(req.headers.host ?? '').split(':')[0] };
    if (!this.scmAuthorized(resource, req)) return send(res, 401, undefined, { 'www-authenticate': `Basic realm="${names.scmHost}"` });
    const method = req.method.toUpperCase(), path = withoutTrailing(url.pathname, '/') || '/';
    const deploy = method === 'POST' && (path === '/api/zipdeploy' || path === '/api/publish');
    if (deploy) {
      const description = describeWebApp(resource);
      if (description.mode === 'container') {
        return error(res, 400, 'ZipDeployNotSupported', 'This web app runs a custom container; deploy a new image through siteConfig.linuxFxVersion instead.');
      }
      const type = path === '/api/publish' ? lower(url.searchParams.get('type') ?? 'zip') : 'zip';
      if (!['zip', 'jar'].includes(type)) {
        return error(res, 501, 'GlobalStackDeploymentTypeNotImplemented', `OneDeploy type '${type}' is not implemented locally; zip and jar are supported.`);
      }
      let payload;
      try { payload = await readRaw(req, this.maxPackageBytes); }
      catch (failure) {
        if (failure instanceof PayloadTooLarge) return error(res, 413, 'RequestBodyTooLarge', 'The deployment package exceeds the local size limit.');
        throw failure;
      }
      if (payload.length === 0) return error(res, 400, 'InvalidDeploymentPackage', 'A deployment request must include a non-empty package.');
      let files;
      if (type === 'jar') files = new Map([['app.jar', payload]]);
      else {
        try { files = new Map(readZipEntries(payload).map(item => [item.name, item.data])); }
        catch (failure) {
          if (failure instanceof ZipArchiveError) return error(res, 400, 'InvalidDeploymentPackage', failure.message);
          throw failure;
        }
      }
      const deployment = this.recordDeployment(entry, resource, { files, scmHost: names.scmHost,
        deployer: path === '/api/publish' ? 'OneDeploy' : 'ZipDeploy',
        message: description.mode === 'unsupported' ? `Content stored only: ${description.reason}` : 'Created via a push deployment' });
      await this.onDeployment(resource.id, deployment);
      const asynchronous = ['isasync', 'async'].some(name => [...url.searchParams].some(([key, value]) => lower(key) === name && lower(value) === 'true'));
      if (asynchronous) return send(res, 202, undefined, { location: `https://${names.scmHost}/api/deployments/latest`, 'retry-after': '1' });
      return send(res, 200, undefined);
    }
    if (method === 'GET' && path === '/api/deployments') return send(res, 200, entry.deployments.map(({ log, ...item }) => item));
    const match = /^\/api\/deployments\/([^/]+)(\/log)?$/.exec(path);
    if (method === 'GET' && match) {
      const deployment = match[1] === 'latest' ? entry.deployments[0] : entry.deployments.find(item => item.id === match[1]);
      if (!deployment) return error(res, 404, 'DeploymentNotFound', `Deployment '${match[1]}' was not found.`);
      const { log, ...item } = deployment;
      return send(res, 200, match[2] ? log : item);
    }
    return error(res, 404, 'NotFound', `No local SCM route handles ${method} ${path}.`);
  }

  async handle(req, res) {
    try { return await this.dispatch(req, res); }
    catch {
      if (!res.headersSent) return error(res, 500, 'InternalServerError', 'The local App Service front end failed to handle the request.');
      res.destroy();
    }
  }

  async dispatch(req, res) {
    const target = this.route(req.headers.host);
    if (!target) return error(res, 404, 'SiteNotFound', 'The web app host was not found.');
    const { entry } = target, resource = this.resource(entry.id);
    if (!resource) return error(res, 404, 'SiteNotFound', 'The web app host was not found.');
    const url = new URL(req.url, 'http://localhost');
    if (target.scm) return this.handleScm(req, res, entry, resource, url);
    if (this.enforceHttpsOnly && resource.properties?.httpsOnly === true && !this.isHttps(req)) {
      return send(res, 301, undefined, { location: `https://${String(req.headers.host).split(':')[0]}${req.url}` });
    }
    if (resource.properties?.state === 'Stopped' || resource.properties?.enabled === false) return send(res, 403, stoppedPage);
    const denied = await this.authorize?.({ resourceId: resource.id, req });
    if (denied) {
      if (denied.challenge) res.setHeader('www-authenticate', denied.challenge);
      if (denied.status === 401 || denied.status === 403) return send(res, denied.status, undefined);
      return error(res, denied.status, denied.code, 'The configured App Service authentication mode is not emulated.');
    }
    const description = describeWebApp(resource);
    if (description.mode === 'unsupported') return error(res, 501, 'GlobalStackAppServiceRuntimeNotEmulated', description.reason);
    const worker = this.nativeWorkers.get(lower(resource.id));
    if (worker) return forwardNativeFunction(req, res, worker.origin, { kind: 'AppService', ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}) });
    if (description.mode === 'stack' && !entry.content) return send(res, 200, placeholder(webAppHostNames(resource)?.host ?? ''));
    return error(res, 503, 'NativeAppServiceWorkerNotProvisioned', 'The web app has no running local worker. Check that Docker workloads are enabled and the image is in the local catalog.');
  }

  handler() { return (req, res) => this.handle(req, res); }
}

export function createAppServiceRouter(options) {
  return new AppServiceRouter(options);
}

