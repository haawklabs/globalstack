import { assignmentsAt } from '../../core/src/group-inventory.mjs';
import { publicEndpointDenied } from './private-link-access.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { forwardedHost, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { URL } from 'node:url';
import { evaluateSearch } from './search-query.mjs';
import { semanticSearch } from './search-semantic.mjs';
import { searchTokenAuthorizer } from './search-token-auth.mjs';
import { runBlobIndexer, validateBlobDataSource, validateBlobIndexer, validateBlobIndexerAccess } from './search-blob-indexer.mjs';
import { checkJsonShape, maxVectorScalars, readRequestBody, refuseComplexJson } from '../../core/src/json-limits.mjs';

async function readBody(req) {
  // An upload of vectors is far longer as text than in memory.
  const text = (await readRequestBody(req, 64 * 1024 * 1024)).toString('utf8');
  if (!text) return null;
  checkJsonShape(text, { maxScalars: maxVectorScalars });
  try {
    return JSON.parse(text);
  } catch {
    return { __invalidJson: true };
  }
}

function sendJson(res, status, body, headers = {}) {
  if (status >= 400) res.explainError?.(body?.error ?? body);
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    'request-id': randomBytes(8).toString('hex'),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message, details) {
  sendJson(res, status, { error: { code, message, ...(details ? { details } : {}) } });
}

function serviceKey(serviceName) {
  return String(serviceName ?? '').toLowerCase();
}

function serviceFromHost(host) {
  const hostname = String(host ?? '').split(':')[0].toLowerCase();
  if (!hostname.endsWith('.search.windows.net')) return null;
  return hostname.split('.')[0] ?? null;
}

function requestHost(req) {
  return forwardedHost(req.headers) ?? req.headers.host;
}

function requireApiVersion(url) {
  const apiVersion = url.searchParams.get('api-version');
  if (!apiVersion) return { status: 400, code: 'MissingApiVersionParameter', message: 'The api-version query parameter is required.' };
  if (!['2024-07-01', '2025-09-01', '2026-04-01'].includes(apiVersion)) {
    return { status: 400, code: 'UnsupportedApiVersion', message: `The api-version '${apiVersion}' is not supported by this local Azure AI Search surface.` };
  }
  return null;
}

function requireAuth(req) {
  if (req.headers['api-key'] || String(req.headers.authorization ?? '').match(/^Bearer\s+.+/i)) return null;
  return { status: 403, code: 'Forbidden', message: 'Azure AI Search requests require an api-key or Bearer token.' };
}

const bearerToken = req => /^Bearer\s+.+/i.test(String(req.headers.authorization ?? ''));

// Query keys may only read documents: search, suggest, autocomplete, count and lookup.
function queryKeyAllowed(method, pathname) {
  const docs = /^\/indexes(?:\('[^']+'\)|\/[^/]+)\/docs(?:$|\/|\(|\/\$count$)/.test(pathname);
  if (!docs) return false;
  if (method === 'GET') return true;
  return method === 'POST' && /\/docs\/(?:search|suggest|autocomplete)\.post\.(?:search|suggest|autocomplete)$|\/docs\/(?:search|suggest|autocomplete)$/.test(pathname);
}

// A deployed service checks a presented api-key against its own keys; services with no ARM resource keep accepting any key.
function keyError(req, store, service, deployed, method, pathname) {
  const key = req.headers['api-key'];
  if (!key || !deployed || bearerToken(req) || typeof store?.searchKeyAccess !== 'function') return null;
  if (deployed.properties?.disableLocalAuth === true) return { status: 403, code: 'Forbidden', message: 'Key-based authentication is disabled for this Search service.' };
  const access = store.searchKeyAccess(service.resourceId, String(key));
  if (!access) return { status: 403, code: 'Forbidden', message: 'The api-key is not valid for this Search service.' };
  if (access === 'query' && !queryKeyAllowed(method, pathname)) return { status: 403, code: 'Forbidden', message: 'A query key can only read documents.' };
  return null;
}

// Azure fills every field attribute and the index-level collections on create; a client reading the index back
// sees the effective definition, not the submitted one.
function withIndexDefaults(definition) {
  const simple = type => !String(type).startsWith('Collection(');
  const fields = definition.fields.map(field => {
    const text = ['Edm.String', 'Collection(Edm.String)'].includes(field.type), vector = field.type === 'Collection(Edm.Single)';
    return { key: false, retrievable: !field.vectorSearchProfile, stored: true, searchable: text || vector,
      filterable: !vector, sortable: simple(field.type) && field.type !== 'Edm.GeographyPoint', facetable: !vector && field.type !== 'Edm.GeographyPoint',
      analyzer: null, searchAnalyzer: null, indexAnalyzer: null, normalizer: null, dimensions: null, vectorSearchProfile: null, vectorEncoding: null,
      synonymMaps: [], ...field };
  });
  return { scoringProfiles: [], defaultScoringProfile: null, corsOptions: null, suggesters: [], analyzers: [], tokenizers: [], tokenFilters: [],
    charFilters: [], normalizers: [], similarity: { '@odata.type': '#Microsoft.Azure.Search.BM25Similarity' }, semantic: null, vectorSearch: null,
    ...definition, fields };
}

function indexNameFromPath(pathname) {
  let match = pathname.match(/^\/indexes\('([^']+)'\)(?:\/|$)/);
  if (match) return decodeURIComponent(match[1]);
  match = pathname.match(/^\/indexes\/([^/]+)(?:\/|$)/);
  if (match) return decodeURIComponent(match[1]);
  return null;
}

function namedResource(pathname, collection) {
  const match = new RegExp(`^/${collection}\\('([^']+)'\\)(?:$|/)`).exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

function validateIndex(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.__invalidJson) {
    return 'Index payload must be a JSON object.';
  }
  if (!body.name || typeof body.name !== 'string') return 'Index payload requires a string name.';
  if (!Array.isArray(body.fields) || body.fields.length === 0) return 'Index payload requires at least one field.';
  const keyCount = body.fields.filter(field => field?.key === true).length;
  if (keyCount > 1) {
    const message = `Found ${keyCount} key fields in index '${body.name}'. Each index must have exactly one key field.`;
    return { code: 'OperationNotAllowed', message: `The request is invalid. Details: index : ${message}`,
      details: [{ code: 'CompoundKeysNotSupported', message: `${message} Parameters: index` }] };
  }
  if (keyCount === 0) return 'Index payload requires exactly one key field.';
  for (const field of body.fields) {
    if (!field?.name || typeof field.name !== 'string') return 'Each index field requires a string name.';
    if (!field?.type || typeof field.type !== 'string') return `Field '${field.name}' requires a string type.`;
  }
  return null;
}

function etagFor(value) {
  return `"${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)}"`;
}

function keyField(index) {
  return index.fields.find(field => field.key === true)?.name ?? 'id';
}

export class SearchRouter {
  constructor({ store, storageRouter, tokenTrusts = [], scheduleIndexerJob = callback => setImmediate(callback), embed = null } = {}) {
    if (!Array.isArray(tokenTrusts)) throw new Error('Search token trusts must be an array.');
    if (typeof scheduleIndexerJob !== 'function') throw new Error('Indexer job scheduler must be a function.');
    this.store = store;
    this.storageRouter = storageRouter;
    this.scheduleIndexerJob = scheduleIndexerJob;
    this.embed = embed;
    this.workloadAuthorization = tokenTrusts.length ? searchTokenAuthorizer({ store, trusts: tokenTrusts }) : null;
    this.services = new Map();
  }

  registerService({ serviceName, endpoint, resourceId }) {
    const name = String(serviceName);
    const existing = this.services.get(serviceKey(name));
    this.services.set(serviceKey(name), {
      serviceName: name, resourceId,
      endpoint: endpoint ?? `https://${name}.search.windows.net`,
      indexes: existing?.indexes ?? new Map(),
      dataSources: existing?.dataSources ?? new Map(),
      indexers: existing?.indexers ?? new Map(),
    });
  }

  unregisterService(serviceName) {
    for (const indexer of this.services.get(serviceKey(serviceName))?.indexers.values() ?? []) {
      clearInterval(indexer.timer);
      indexer.pending = false;
    }
    this.services.delete(serviceKey(serviceName));
  }

  resolveIndexScope(route) {
    if (route.providerNamespace?.toLowerCase() !== 'microsoft.search') return null;
    const parts = route.typePath.split('/');
    if (parts.length !== 4 || parts[0].toLowerCase() !== 'searchservices' || parts[2].toLowerCase() !== 'indexes') return null;
    const service = this.services.get(serviceKey(parts[1]));
    const parent = `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/Microsoft.Search/searchServices/${parts[1]}`;
    if (service?.resourceId?.toLowerCase() !== parent.toLowerCase() || !this.store?.resources.has(parent.toLowerCase()) || !service.indexes.has(parts[3])) return null;
    return { id: `${service.resourceId}/indexes/${parts[3]}` };
  }

  serviceForHost(host) {
    const hostname = String(host ?? '').split(':')[0].toLowerCase();
    const byEndpoint = [...this.services.values()].find(service => new URL(service.endpoint).host.toLowerCase() === hostname);
    if (byEndpoint) return byEndpoint;
    return this.services.get(serviceKey(serviceFromHost(host)));
  }

  handler() {
    return refuseComplexJson(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const method = req.method.toUpperCase();
      const versionError = requireApiVersion(url);
      if (versionError) return sendError(res, versionError.status, versionError.code, versionError.message);

      if (!this.workloadAuthorization) {
        const legacyError = requireAuth(req);
        if (legacyError) return sendError(res, legacyError.status, legacyError.code, legacyError.message);
      }
      const service = this.serviceForHost(requestHost(req));
      if (!service) return sendError(res, 404, 'SearchServiceNotFound', 'The Azure AI Search service host was not found.');
      const deployed = service.resourceId && this.store?.resources.get(service.resourceId.toLowerCase());
      if (deployed && publicEndpointDenied(this.store, req, { resource: deployed, groupId: 'searchService', hostname: new URL(service.endpoint).hostname,
        ipRules: deployed.properties?.networkRuleSet?.ipRules ?? [] })) {
        return sendError(res, 403, 'Forbidden', 'Public access to this Search service is disabled or restricted by IP rules for this client.');
      }
      const invalidKey = keyError(req, this.store, service, deployed, method, url.pathname);
      if (invalidKey) return sendError(res, invalidKey.status, invalidKey.code, invalidKey.message);
      if (deployed?.properties?.disableLocalAuth === true && !this.workloadAuthorization) {
        return sendError(res, 501, 'NotImplemented', 'This Search service requires workload-token verification, but no token trust is configured.');
      }
      let indexName, dataSourceName, indexerName;
      try {
        indexName = indexNameFromPath(url.pathname);
        dataSourceName = namedResource(url.pathname, 'datasources');
        indexerName = namedResource(url.pathname, 'indexers');
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return sendError(res, 400, 'InvalidRequestParameter', 'Malformed percent-encoding in request path.');
      }
      // A request with a bearer token is authorized by the token; a key-only request was checked above.
      const keyAccepted = Boolean(req.headers['api-key'] && deployed && !bearerToken(req) && typeof this.store?.searchKeyAccess === 'function');
      const authError = keyAccepted ? null : this.workloadAuthorization
        ? await this.workloadAuthorization({ req, url, service, indexName }) : requireAuth(req);
      if (authError) return sendError(res, authError.status, authError.code, authError.message);

      if (url.pathname === '/indexes' && method === 'GET') {
        return sendJson(res, 200, { '@odata.context': `${service.endpoint}/$metadata#indexes`, value: [...service.indexes.values()].map(index => index.definition) });
      }

      if (indexName && (method === 'PUT' || method === 'POST') && /^\/indexes\('[^']+'\)$/.test(url.pathname)) {
        const body = await readBody(req);
        const validation = validateIndex(body);
        if (validation) return typeof validation === 'string'
          ? sendError(res, 400, 'InvalidRequestParameter', validation)
          : sendJson(res, 400, { error: validation });
        if (body.name !== indexName) return sendError(res, 400, 'InvalidRequestParameter', 'Index name in URI and body must match.');
        const definition = withIndexDefaults({ ...structuredClone(body), '@odata.etag': etagFor(body) });
        const existed = service.indexes.has(indexName);
        service.indexes.set(indexName, {
          definition,
          fields: definition.fields,
          documents: service.indexes.get(indexName)?.documents ?? new Map(),
        });
        return sendJson(res, existed ? 200 : 201, { '@odata.context': `${service.endpoint}/$metadata#indexes/$entity`, ...definition }, { etag: definition['@odata.etag'] });
      }

      const index = indexName ? service.indexes.get(indexName) : null;
      if (indexName && !index) return sendError(res, 404, 'IndexNotFound', `Index '${indexName}' was not found.`);

      if (indexName && method === 'GET' && /^\/indexes\('[^']+'\)$/.test(url.pathname)) {
        return sendJson(res, 200, { '@odata.context': `${service.endpoint}/$metadata#indexes/$entity`, ...index.definition }, { etag: index.definition['@odata.etag'] });
      }

      if (indexName && method === 'DELETE' && /^\/indexes\('[^']+'\)$/.test(url.pathname)) {
        service.indexes.delete(indexName);
        if (this.store && service.resourceId) for (const grant of assignmentsAt(this.store.resources, `${service.resourceId}/indexes/${indexName}`)) {
          this.store.resources.delete(grant.id.toLowerCase());
        }
        return sendJson(res, 204);
      }

      if (indexName && method === 'GET' && url.pathname.endsWith('/docs/count')) {
        return sendJson(res, 200, index.documents.size);
      }

      if (indexName && method === 'POST' && url.pathname.endsWith('/docs/search.index')) {
        const body = await readBody(req);
        if (!Array.isArray(body?.value)) return sendError(res, 400, 'InvalidDocumentBatch', 'Document indexing payload requires a value array.');
        if (!keyAccepted && this.workloadAuthorization) {
          const refused = await this.workloadAuthorization({ req, url, service, indexName, batch: body.value });
          if (refused) return sendError(res, refused.status, refused.code, refused.message);
        }
        const key = keyField(index);
        // Azure validates the whole batch first: a vector whose length differs from the field's dimensions
        // rejects the request with 400 and nothing is written.
        const vectorFields = index.fields.filter(field => Number.isSafeInteger(field.dimensions));
        for (const action of body.value) {
          if ((action['@search.action'] ?? 'upload') === 'delete') continue;
          for (const field of vectorFields) {
            const value = action[field.name];
            if (value === undefined || value === null) continue;
            if (!Array.isArray(value) || value.length !== field.dimensions || value.some(item => typeof item !== 'number')) {
              return sendError(res, 400, '', `The request is invalid. Details: The vector field '${field.name}', with dimension of '${field.dimensions}', expects a length of '${field.dimensions}'. However, the provided vector has a length of '${Array.isArray(value) ? value.length : 0}'. Please ensure your vector length matches the field's dimension.`);
            }
          }
        }
        const results = [];
        for (const action of body.value) {
          const searchAction = action['@search.action'] ?? 'upload';
          const keyValue = action[key];
          if (typeof keyValue !== 'string' || keyValue.length === 0) {
            return sendError(res, 400, 'InvalidDocumentKey', `Document action requires string key field '${key}'.`);
          }
          if (searchAction === 'delete') {
            index.documents.delete(keyValue);
          } else if (['upload', 'mergeOrUpload'].includes(searchAction)) {
            const copy = { ...structuredClone(action) };
            delete copy['@search.action'];
            index.documents.set(keyValue, copy);
          } else if (searchAction === 'merge') {
            if (!index.documents.has(keyValue)) return sendError(res, 404, 'DocumentNotFound', `Document '${keyValue}' was not found.`);
            const copy = { ...structuredClone(action) };
            delete copy['@search.action'];
            index.documents.set(keyValue, { ...index.documents.get(keyValue), ...copy });
          } else {
            return sendError(res, 400, 'InvalidDocumentAction', `Document action '${searchAction}' is not supported.`);
          }
          results.push({ key: keyValue, status: true, statusCode: searchAction === 'delete' ? 200 : 201 });
        }
        return sendJson(res, 200, { value: results });
      }

      if (indexName && method === 'POST' && (url.pathname.endsWith('/docs/search') || url.pathname.endsWith('/docs/search.post.search'))) {
        const body = await readBody(req);
        const result = body?.queryType === 'semantic' ? await semanticSearch(index, body, { embed: this.embed }) : evaluateSearch(index, body);
        if (result.error) return sendError(res, result.error.status, result.error.code, result.error.message, result.error.details);
        return sendJson(res, 200, { '@odata.context': `${service.endpoint}/indexes('${indexName}')/$metadata#docs(*)`, ...result.body });
      }

      if (method === 'GET' && url.pathname === '/datasources') {
        return sendJson(res, 200, { value: [...service.dataSources.values()].map(source => source.definition) });
      }
      if (method === 'GET' && url.pathname === '/indexers') {
        return sendJson(res, 200, { value: [...service.indexers.values()].map(indexer => indexer.definition) });
      }
      if (dataSourceName && url.pathname === `/datasources('${dataSourceName}')`) {
        if (method === 'GET') {
          const source = service.dataSources.get(dataSourceName);
          return source ? sendJson(res, 200, source.definition) : sendError(res, 404, 'DataSourceNotFound', `Data source '${dataSourceName}' was not found.`);
        }
        if (method === 'DELETE') {
          service.dataSources.delete(dataSourceName);
          return sendJson(res, 204);
        }
        if (method === 'PUT') {
          const body = await readBody(req);
          const error = validateBlobDataSource(body);
          if (error) return sendError(res, error.status, error.code, error.message);
          if (body.name !== dataSourceName) return sendError(res, 400, 'InvalidRequestParameter', 'Data source name in URI and body must match.');
          const exists = service.dataSources.has(dataSourceName);
          const definition = { ...structuredClone(body), '@odata.etag': etagFor(body) };
          service.dataSources.set(dataSourceName, { definition });
          return sendJson(res, exists ? 200 : 201, definition, { etag: definition['@odata.etag'] });
        }
      }
      if (indexerName && url.pathname === `/indexers('${indexerName}')`) {
        if (method === 'GET') {
          const indexer = service.indexers.get(indexerName);
          return indexer ? sendJson(res, 200, indexer.definition) : sendError(res, 404, 'IndexerNotFound', `Indexer '${indexerName}' was not found.`);
        }
        if (method === 'DELETE') {
          const indexer = service.indexers.get(indexerName);
          clearInterval(indexer?.timer);
          if (indexer) indexer.pending = false;
          service.indexers.delete(indexerName);
          return sendJson(res, 204);
        }
        if (method === 'PUT') {
          const body = await readBody(req);
          const error = validateBlobIndexer(body, service);
          if (error) return sendError(res, error.status, error.code, error.message);
          if (body.name !== indexerName) return sendError(res, 400, 'InvalidRequestParameter', 'Indexer name in URI and body must match.');
          const accessError = validateBlobIndexerAccess(body, service, this.store);
          if (accessError) return sendError(res, accessError.status, accessError.code, accessError.message);
          const prior = service.indexers.get(indexerName);
          clearInterval(prior?.timer);
          if (prior) prior.pending = false;
          const definition = { ...structuredClone(body), '@odata.etag': etagFor(body) };
          const indexer = { definition, checkpoint: prior?.checkpoint ?? new Map(), lastResult: prior?.lastResult ?? null,
            history: prior?.history ?? [], pending: false };
          indexer.timer = setInterval(() => this.executeIndexer(service, indexer), 300_000);
          indexer.timer.unref();
          service.indexers.set(indexerName, indexer);
          return sendJson(res, prior ? 200 : 201, definition, { etag: definition['@odata.etag'] });
        }
      }
      if (indexerName && url.pathname === `/indexers('${indexerName}')/search.run` && method === 'POST') {
        const indexer = service.indexers.get(indexerName);
        if (!indexer) return sendError(res, 404, 'IndexerNotFound', `Indexer '${indexerName}' was not found.`);
        this.executeIndexer(service, indexer);
        return sendJson(res, 202);
      }
      if (indexerName && url.pathname === `/indexers('${indexerName}')/search.status` && method === 'GET') {
        const indexer = service.indexers.get(indexerName);
        if (!indexer) return sendError(res, 404, 'IndexerNotFound', `Indexer '${indexerName}' was not found.`);
        return sendJson(res, 200, { name: indexerName, status: 'running', lastResult: indexer.lastResult,
          executionHistory: indexer.history });
      }

      if (/^\/(datasources|indexers)(?:\(|\/|$)/.test(url.pathname)) {
        return sendError(res, 501, 'NotImplemented', 'This Azure AI Search data source or indexer operation is not implemented.');
      }

      return sendError(res, 404, 'RouteNotFound', `No Azure AI Search route handled ${url.pathname}.`);
    }, sendError);
  }

  executeIndexer(service, indexer) {
    if (indexer.pending) return;
    indexer.pending = true;
    const started = new Date().toISOString();
    // Azure reports the last completed run here, even while a new run is pending.
    // The first run has no result or history until it completes.
    this.scheduleIndexerJob(() => {
      if (!indexer.pending || service.indexers.get(indexer.definition.name) !== indexer) return;
      indexer.pending = false;
      let outcome;
      try { outcome = runBlobIndexer({ service, indexer, storageRouter: this.storageRouter, store: this.store }); }
      catch {
        outcome = { status: 'transientFailure', startTime: started, endTime: new Date().toISOString(),
          itemsProcessed: 0, itemsFailed: 1, errors: [{ errorMessage: 'Indexer execution failed.', statusCode: 500 }], warnings: [] };
      }
      indexer.lastResult = outcome;
      indexer.history.unshift(outcome);
      indexer.history.length = Math.min(indexer.history.length, 20);
    });
  }
}

export function createSearchRouter(options) {
  return new SearchRouter(options);
}

export function createSearchRouterServer(router = createSearchRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
