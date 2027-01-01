import { isFunctionAppKind } from './provider-validation.mjs';
import { databaseSetting } from './sql-database-settings.mjs';
import { azureErrorText } from './arm-error-text.mjs';
import { armResponseReplacer, hiddenResponse, readableResource, resourceResponse, withoutBillingFeatures } from './arm-response.mjs';
import { within } from './management-locks.mjs';
import { forwardedProtocol } from '../../core/src/host-allowlist.mjs';
import { loopbackStorageSuffix, storageEndpointBase } from '../../core/src/storage-endpoints.mjs';
import { loopbackKeyVaultSuffix } from '../../core/src/key-vault-endpoints.mjs';
import { URL } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { storedChildResourceTypes, supportedCapabilities } from '../../core/src/azure-tier1-capabilities.mjs';
import { canonicalProviderRoute, canonicalResourceId, canonicalResourceType } from '../../core/src/resource-type-names.mjs';
import { listActionResultForResourceId, listKeysResultForResourceId, zonalNetworkTypes } from '../../core/src/resource-store.mjs';
import { summarizeCapability } from '../../core/src/hybrid-coverage.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { isSecret, keyHash } from '../../core/src/local-keys.mjs';
import { assembling, checkTemplateCounts, checkValue, cloned, copied, examined, exceed, expandedPart, expressionLimit, hasTemplateMeter, kept, keysOf, makingText, nesting, produced, producingItems,
  step, templateLimits, withTemplateMeter, writingTemplate, writtenResource } from './arm-expression-meter.mjs';
import { textIndexOf, textReplace, textSplit } from './arm-text-search.mjs';
import { checkJsonShape, JsonShapeError, parseBoundedJson } from '../../core/src/json-limits.mjs';
import { storageLimitCode } from '../../core/src/stored-records.mjs';
const requestBodies = new WeakMap();
const responseReplacers = new WeakMap();

/** Use a replacer other than the default for every JSON body sent on this response. */
export function setResponseReplacer(res, replacer) {
  responseReplacers.set(res, replacer);
}

export function readBody(req) {
  if (!requestBodies.has(req)) requestBodies.set(req, parseRequestBody(req));
  return requestBodies.get(req);
}

export const maxArmBodyBytes = 8 * 1024 * 1024;
const maxFormFields = 1000;

function bodyTooLarge(req) {
  req.resume();
  const error = new Error('ARM request body exceeds the 8 MiB limit.');
  error.code = 'GLOBALSTACK_BODY_TOO_LARGE';
  return error;
}

async function parseRequestBody(req) {
  if (Number(req.headers['content-length']) > maxArmBodyBytes) throw bodyTooLarge(req);
  let bytes = 0;
  const chunks = [];
  // Preserve the socket long enough to return 413 when a chunked body exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxArmBodyBytes) throw bodyTooLarge(req);
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  rawBodies.set(req, text);
  if (!text) return {};
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    if (text.split('&', maxFormFields + 1).length > maxFormFields) throw new JsonShapeError(`The form holds more than the ${maxFormFields} fields GlobalStack accepts.`);
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  checkJsonShape(text);
  try {
    return JSON.parse(text);
  } catch {
    return unquotedTemplateBody(text) ?? { raw: text };
  }
}
const rawBodies = new WeakMap();

// `az deployment ... create` writes the template into the body under an unquoted `template:` key, which Azure's parser accepts.
function unquotedTemplateBody(text) {
  const pattern = /([{,]\s*)template:/g;
  // Every try parses the body again, so a body that repeats the key must not be tried without end.
  for (let match = pattern.exec(text), tries = 0; match && tries < 16; match = pattern.exec(text), tries += 1) {
    const at = match.index + match[1].length;
    try { return JSON.parse(`${text.slice(0, at)}"template":${text.slice(at + 'template:'.length)}`); }
    catch { /* try the next occurrence */ }
  }
  return null;
}

export function sendJson(res, status, body, headers = {}) {
  if (status >= 400) res.explainError?.(body?.error ?? body);
  if (status >= 400 && res.req) res.req.armErrorCode = body?.error?.code ?? body?.code ?? body?.Code;
  if (status >= 400 && body?.error && res.req) {
    if (body.error.code === storageLimitCode) res.req.refusedLimit = 'storedRecords';
    const message = azureErrorText({ method: res.req.method, url: res.req.url, rawBody: rawBodies.get(res.req), error: body.error, resourceExists: res.req.armResourceExists });
    if (message !== body.error.message) body = { ...body, error: { ...body.error, message } };
  }
  if (status === 200 && res.req?.readableList) {
    const answer = res.req.readableList(body);
    delete res.req.readableList;
    return sendJson(res, answer.status, answer.body, headers);
  }
  const payload = body === undefined ? '' : JSON.stringify(hiddenResponse(resourceResponse(body), res.req?.method === 'GET'), responseReplacers.get(res) ?? armResponseReplacer, 2);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

export function sendError(res, status, code, message, details = []) {
  sendJson(res, status, {
    error: {
      code,
      message,
      details,
    },
  });
}

export function facadeOrigin(req) {
  const proto = forwardedProtocol(req.headers) ?? (req.socket?.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers.host ?? '127.0.0.1'}`;
}

export const localIdentity = {
  subscriptionId: process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID ?? process.env.ARM_SUBSCRIPTION_ID ?? process.env.AZURE_SUBSCRIPTION_ID ?? '00000000-0000-0000-0000-000000000000',
  tenantId: process.env.GLOBALSTACK_AZURE_TENANT_ID ?? process.env.ARM_TENANT_ID ?? process.env.AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000',
  clientId: process.env.GLOBALSTACK_AZURE_CLIENT_ID ?? process.env.ARM_CLIENT_ID ?? process.env.AZURE_CLIENT_ID ?? '11111111-1111-1111-1111-111111111111',
  objectId: process.env.GLOBALSTACK_AZURE_OBJECT_ID ?? '22222222-2222-2222-2222-222222222222',
  clientSecret: process.env.GLOBALSTACK_AZURE_CLIENT_SECRET ?? process.env.ARM_CLIENT_SECRET ?? process.env.AZURE_CLIENT_SECRET ?? 'globalstack',
};

function base64UrlEncodeJson(value) {
  return Buffer.from(JSON.stringify(value))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function deterministicJwtAccessToken() {
  if (process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN) {
    return process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN;
  }
  const header = {
    alg: 'none',
    typ: 'JWT',
  };
  const payload = {
    aud: 'https://management.azure.com/',
    iss: `https://sts.windows.net/${localIdentity.tenantId}/`,
    iat: 1704067200,
    nbf: 1704067200,
    exp: 4070908800,
    aio: 'globalstack-local-token',
    app_displayname: 'GlobalStack Local Identity',
    appid: localIdentity.clientId,
    appidacr: '1',
    idtyp: 'app',
    oid: localIdentity.objectId,
    rh: 'globalstack-local-identity',
    sub: localIdentity.objectId,
    tid: localIdentity.tenantId,
    uti: 'globalstack-local-uti',
    ver: '1.0',
    xms_tcdt: '1704067200',
  };
  return `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}.`;
}

localIdentity.accessToken = deterministicJwtAccessToken();

const printable = /^[\x21-\x7e]{32,}$/;

/**
 * True when GLOBALSTACK_ROLE_CHECKS is on. The local identity is then the administrator: its secret must be given, and its
 * token is random unless one is given. Throws for a setting under which a public value would be an administrator credential.
 */
export function roleChecks(env = process.env) {
  const value = env.GLOBALSTACK_ROLE_CHECKS ?? '';
  if (['', 'off', 'false'].includes(value)) return false;
  if (value !== 'true') throw new Error('GLOBALSTACK_ROLE_CHECKS must be "true" or "off".');
  if (!printable.test(process.env.GLOBALSTACK_AZURE_CLIENT_SECRET ?? '')) {
    throw new Error('GLOBALSTACK_ROLE_CHECKS is on, so GLOBALSTACK_AZURE_CLIENT_SECRET must hold an administrator secret of at least 32 printable characters without spaces. '
      + 'Generate one with "openssl rand -hex 32", and keep it from the agent.');
  }
  if (!process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN) {
    if (localIdentity.accessToken.endsWith('.')) localIdentity.accessToken += randomBytes(32).toString('base64url');
  } else if (!printable.test(localIdentity.accessToken) || localIdentity.accessToken.endsWith('.')) {
    throw new Error('GLOBALSTACK_ROLE_CHECKS is on, so GLOBALSTACK_AZURE_ACCESS_TOKEN must hold a secret of at least 32 printable characters that does not end with a period, or be unset.');
  }
  return true;
}

export function activeSubscriptionId() {
  return process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID
    ?? process.env.ARM_SUBSCRIPTION_ID
    ?? process.env.AZURE_SUBSCRIPTION_ID
    ?? localIdentity.subscriptionId;
}

export function tokenTenant(pathname) {
  const raw = segments(pathname);
  const oauthIndex = raw.findIndex(segment => segment.toLowerCase() === 'oauth2');
  if (oauthIndex <= 0) return localIdentity.tenantId;
  return raw[oauthIndex - 1];
}

export function discoveryTenant(pathname) {
  const raw = segments(pathname);
  const wellKnownIndex = raw.findIndex(segment => segment.toLowerCase() === '.well-known');
  if (wellKnownIndex <= 0) return localIdentity.tenantId;
  if (raw[wellKnownIndex - 1]?.toLowerCase() === 'v2.0' && wellKnownIndex >= 2) {
    return raw[wellKnownIndex - 2];
  }
  return raw[wellKnownIndex - 1] ?? localIdentity.tenantId;
}

export function isPublicRoute(method, pathname) {
  if (method === 'GET' && pathname === '/_globalstack/health') return true;
  if (method === 'GET' && pathname === '/_globalstack/tls/certificate') return true;
  if (method === 'GET' && pathname === '/_globalstack/capabilities') return true;
  if (method === 'GET' && pathname === '/_globalstack/coverage') return true;
  if (method === 'GET' && pathname === '/metadata/endpoints') return true;
  if (method === 'GET' && pathname.endsWith('/.well-known/openid-configuration')) return true;
  if (method === 'GET' && pathname.endsWith('/discovery/v2.0/keys')) return true;
  if (method === 'POST' && (pathname.endsWith('/oauth2/token') || pathname.endsWith('/oauth2/v2.0/token'))) return true;
  return false;
}

export function invalidTokenResponse(message = 'Authentication failed. The Authorization header is missing or invalid.') {
  return {
    status: 401,
    body: {
      error: {
        code: 'InvalidAuthenticationToken',
        message,
        details: [{
          code: 'GlobalStackLocalIdentity',
          message: `Use the deterministic local Azure identity for this emulator: subscription ${activeSubscriptionId()}, tenant ${localIdentity.tenantId}. Send the header "Authorization: Bearer globalstack-local-token"; it is a fixed public value, not a secret.`,
        }],
      },
    },
    headers: {
      'www-authenticate': `Bearer authorization_uri="${localIdentity.tenantId}", resource="https://management.azure.com/"`,
    },
  };
}

export function authorizationFailure(subscriptionId) {
  return {
    status: 403,
    body: {
      error: {
        code: 'AuthorizationFailed',
        message: `The client '${localIdentity.clientId}' with object id '${localIdentity.objectId}' does not have authorization to perform this action over scope '/subscriptions/${subscriptionId}' or the scope is invalid.`,
        details: [{
          code: 'GlobalStackSubscriptionMismatch',
          message: `GlobalStack Azure accepts only local subscription ${activeSubscriptionId()} unless GLOBALSTACK_AZURE_SUBSCRIPTION_ID is changed.`,
        }],
      },
    },
  };
}

export function requestSubscriptionId(pathname) {
  const raw = segments(pathname);
  const index = raw.findIndex(segment => segment.toLowerCase() === 'subscriptions');
  return index >= 0 ? raw[index + 1] : null;
}

export function authorizeRequest(req, method, pathname) {
  if (isPublicRoute(method, pathname)) return null;
  const auth = String(req.headers.authorization ?? '');
  const match = auth.match(/^Bearer[ \t]+(\S+)$/i);
  if (!match) return invalidTokenResponse();
  const presentedToken = match[1];
  if (!isSecret(presentedToken, localIdentity.accessToken) && presentedToken !== 'globalstack-local-token') {
    return invalidTokenResponse('The access token is not valid for the GlobalStack Azure local identity.');
  }
  const subscriptionId = requestSubscriptionId(pathname);
  if (subscriptionId && subscriptionId !== activeSubscriptionId()) return authorizationFailure(subscriptionId);
  return null;
}

export function segments(pathname) {
  // A by-ID call may send a whole resource ID as one encoded segment. No other path is read that way, or a spelling of
  // an administrative route would pass the guards that compare its path.
  const normalized = /^\/%2f(subscriptions|providers)(\/|%2f|$)/i.test(pathname) ? decodeURIComponent(pathname) : pathname;
  return normalized.split('/').filter(Boolean).map(segment => decodeURIComponent(segment));
}

/**
 * A management path with every `%2F` settled, so that routing, authorization, locks and the log read the same segments.
 * Behind `providers/<namespace>/` in a resource group an encoded slash separates, because clients send names qualified
 * by their parents that way; the parents are then dropped. Anywhere else it would be part of a name, which no ARM name allows.
 */
export function settledPath(pathname) {
  if (!/%2f/i.test(pathname)) return pathname;
  const parts = segments(pathname);
  const typed = parts[2]?.toLowerCase() === 'resourcegroups' && parts[4]?.toLowerCase() === 'providers' ? 6 : parts.length;
  const head = parts.slice(0, typed), path = [];
  for (const part of parts.slice(typed)) {
    const pieces = part.split('/'), parents = path.filter((_, index) => index % 2 === 1).slice(1 - pieces.length);
    const qualified = path.length % 2 === 1 && pieces.length > 1 && parents.join('/').toLowerCase() === pieces.slice(0, -1).join('/').toLowerCase();
    path.push(...(qualified ? pieces.slice(-1) : pieces));
  }
  if ([...head, ...path].some(part => ['', '.', '..'].includes(part) || part.includes('/'))) {
    throw Object.assign(new URIError('An encoded slash stands in a name.'), { resourceGroupName: head[2]?.toLowerCase() === 'resourcegroups' ? head[3] : undefined });
  }
  return `/${[...head, ...path].map(encodeURIComponent).join('/')}`;
}

export function lowerSegments(pathname) {
  return segments(pathname).map(segment => segment.toLowerCase());
}

export function parseResourceGroupRoute(pathname) {
  const raw = segments(pathname);
  const lower = raw.map(segment => segment.toLowerCase());
  if (lower[0] !== 'subscriptions' || !raw[1]) return null;
  if (lower[2] !== 'resourcegroups') return null;
  return {
    subscriptionId: raw[1],
    resourceGroupName: raw[3] ?? null,
    rest: raw.slice(4),
  };
}

export function parseProviderRoute(pathname) {
  const rgRoute = parseResourceGroupRoute(pathname);
  if (!rgRoute || !rgRoute.resourceGroupName) return null;
  const lowerRest = rgRoute.rest.map(segment => segment.toLowerCase());
  if (lowerRest[0] !== 'providers' || !rgRoute.rest[1]) return null;
  return {
    subscriptionId: rgRoute.subscriptionId,
    resourceGroupName: rgRoute.resourceGroupName,
    providerNamespace: rgRoute.rest[1],
    typePath: rgRoute.rest.slice(2).join('/'),
  };
}

export function providerOperations() {
  return {
    value: supportedCapabilities.flatMap(capability =>
      capability.implementedOperations.map(operation => ({
        name: `GlobalStack.${capability.id}/${operation}`,
        display: {
          provider: 'GlobalStack',
          resource: capability.azureEquivalent,
          operation,
          description: `GlobalStack local operation for ${capability.azureEquivalent}`,
        },
        origin: 'user,system',
        globalstack: summarizeCapability(capability),
      }))
    ),
  };
}

let regions;
export function regionCatalog() {
  return regions ??= JSON.parse(readFileSync(new URL('./data/locations.json', import.meta.url), 'utf8'));
}

export function physicalRegions() {
  return regionCatalog().filter(({ metadata }) => metadata.regionType === 'Physical');
}

export function providerNamespaces(subscriptionId = localIdentity.subscriptionId) {
  // Azure CLI looks for the display names of geoRegions here.
  const locations = physicalRegions().map(({ displayName }) => displayName);
  const grouped = new Map();
  for (const capability of supportedCapabilities) {
    for (const resourceType of capability.resourceTypes) {
      const [namespace, ...types] = resourceType.split('/');
      const existing = grouped.get(namespace) ?? new Set();
      existing.add(types.join('/'));
      grouped.set(namespace, existing);
    }
  }
  grouped.set('Microsoft.Resources', new Set(['resourceGroups', 'deployments']));
  return [...grouped.entries()].map(([namespace, resourceTypes]) => ({
    id: `/subscriptions/${subscriptionId}/providers/${namespace}`,
    namespace,
    registrationState: 'Registered',
    resourceTypes: [...resourceTypes].map(resourceType => ({
      resourceType,
      locations,
      apiVersions: ['2025-04-01', '2024-01-01', '2023-05-01', '2023-03-01', '2023-01-01', '2022-09-01', '2022-06-15', '2021-11-01'],
      capabilities: 'SupportsTags,SupportsLocation',
    })),
  }));
}

const knownNamespaces = new Set(supportedCapabilities.flatMap(({ resourceTypes }) => resourceTypes.map(type => type.split('/')[0].toLowerCase())));

/** The answer to a namespace that cannot exist, or null. The catalogue lacks many real Microsoft namespaces, and those are not invalid. */
export function invalidNamespace(namespace) {
  if (/^microsoft\./i.test(namespace) || knownNamespaces.has(namespace.toLowerCase())) return null;
  return { status: 404, body: { error: { code: 'InvalidResourceNamespace', message: `The resource namespace '${namespace}' is invalid.`, details: [] } } };
}

export function providerNamespace(namespace, subscriptionId = localIdentity.subscriptionId) {
  return providerNamespaces(subscriptionId).find(item => item.namespace.toLowerCase() === String(namespace).toLowerCase()) ?? {
    id: `/subscriptions/${subscriptionId}/providers/${namespace}`,
    namespace,
    registrationState: 'Registered',
    resourceTypes: [],
  };
}

// Clients that read this document derive storage hostnames from suffixes.storage, so the suffix leads back to `origin`.
export function azureEnvironmentMetadata(origin, { storageSuffix = loopbackStorageSuffix } = {}) {
  return {
    name: 'GlobalStackAzureCloud',
    portal: `${origin}/`,
    authentication: {
      loginEndpoint: `${origin}/`,
      audiences: [`${origin}/`, 'https://management.azure.com/'],
      tenant: 'common',
      identityProvider: 'AAD',
    },
    resourceManager: `${origin}/`,
    gallery: `${origin}/`,
    graph: `${origin}/`,
    graphAudience: `${origin}/`,
    microsoftGraphResourceId: `${origin}/`,
    activeDirectory: `${origin}/`,
    activeDirectoryResourceId: `${origin}/`,
    batch: `${origin}/`,
    media: `${origin}/`,
    sqlManagement: `${origin}/`,
    vmImageAliasDoc: `${origin}/metadata/vm-image-aliases`,
    activeDirectoryDataLake: `${origin}/`,
    appInsightsResourceId: origin,
    appServiceResourceId: origin,
    appInsightsTelemetryChannelResourceId: `${origin}/v2/track`,
    attestationResourceId: origin,
    synapseAnalyticsResourceId: origin,
    logAnalyticsResourceId: origin,
    ossrDbmsResourceId: origin,
    suffixes: {
      storage: storageEndpointBase(origin, storageSuffix).domain,
      keyVaultDns: storageEndpointBase(origin, loopbackKeyVaultSuffix).domain,
      sqlServerHostname: 'database.windows.net',
      azureDataLakeStoreFileSystem: 'azuredatalakestore.net',
      azureDataLakeAnalyticsCatalogAndJob: 'azuredatalakeanalytics.net',
      acrLoginServer: 'azurecr.io',
      azureFrontDoorEndpointSuffix: 'azurefd.net',
      storageSyncEndpointSuffix: 'afs.azure.net',
      mhsmDns: 'managedhsm.azure.net',
      mysqlServerEndpoint: 'mysql.database.azure.com',
      postgresqlServerEndpoint: 'postgres.database.azure.com',
      mariadbServerEndpoint: 'mariadb.database.azure.com',
      synapseAnalytics: 'dev.azuresynapse.net',
      attestationEndpoint: 'attest.azure.net',
    },
  };
}

export function tokenResponse() {
  return {
    token_type: 'Bearer',
    expires_in: 3600,
    ext_expires_in: 3600,
    expires_on: '4070908800',
    access_token: localIdentity.accessToken,
  };
}

export function openIdConfiguration(req, pathname) {
  const tenant = discoveryTenant(pathname);
  const origin = facadeOrigin(req);
  const issuer = `${origin}/${tenant}/v2.0`;
  return {
    token_endpoint: `${origin}/${tenant}/oauth2/v2.0/token`,
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    jwks_uri: `${origin}/${tenant}/discovery/v2.0/keys`,
    response_modes_supported: ['query', 'fragment', 'form_post'],
    subject_types_supported: ['pairwise'],
    id_token_signing_alg_values_supported: ['RS256'],
    response_types_supported: ['code', 'id_token', 'code id_token', 'id_token token'],
    scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
    issuer,
    request_uri_parameter_supported: false,
    userinfo_endpoint: `${origin}/openid/userinfo`,
    authorization_endpoint: `${origin}/${tenant}/oauth2/v2.0/authorize`,
    device_authorization_endpoint: `${origin}/${tenant}/oauth2/v2.0/devicecode`,
    http_logout_supported: true,
    frontchannel_logout_supported: true,
    end_session_endpoint: `${origin}/${tenant}/oauth2/v2.0/logout`,
    claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'auth_time', 'acr', 'nonce', 'preferred_username', 'name', 'tid', 'ver', 'at_hash', 'oid', 'appid', 'idtyp'],
    tenant_region_scope: 'NA',
    cloud_instance_name: 'microsoftonline.com',
    cloud_graph_host_name: 'graph.windows.net',
    msgraph_host: 'graph.microsoft.com',
    rbac_url: `${origin}`,
  };
}

export function validateTokenRequest(pathname, body) {
  const tenant = tokenTenant(pathname);
  if (tenant !== localIdentity.tenantId && tenant !== 'common' && tenant !== 'organizations') {
    return {
      status: 400,
      body: {
        error: 'invalid_tenant',
        error_description: `Tenant ${tenant} is not configured for GlobalStack Azure local identity.`,
      },
    };
  }
  const clientId = body.client_id ?? body.clientId;
  const clientSecret = body.client_secret ?? body.clientSecret;
  const grantType = body.grant_type ?? body.grantType;
  if (!clientId || !clientSecret) {
    return {
      status: 401,
      body: {
        error: 'invalid_client',
        error_description: 'client_id and client_secret are required for GlobalStack Azure local token issuance.',
      },
    };
  }
  if (clientId !== localIdentity.clientId || !isSecret(clientSecret, localIdentity.clientSecret)) {
    return {
      status: 401,
      body: {
        error: 'invalid_client',
        error_description: 'The supplied client credentials do not match the deterministic GlobalStack Azure local identity.',
      },
    };
  }
  if (grantType && grantType !== 'client_credentials') {
    return {
      status: 400,
      body: {
        error: 'unsupported_grant_type',
        error_description: 'GlobalStack Azure local token issuance currently supports client_credentials.',
      },
    };
  }
  return null;
}

/** A child type is stored only when it is registered or listed; a known parent does not vouch for an unknown child. */
export const storedResourceType = type => Boolean(exactCapabilityForResourceType(type)) || storedChildResourceTypes.has(type.toLowerCase());

export function exactCapabilityForResourceType(type) {
  const normalized = String(type ?? '').toLowerCase();
  return supportedCapabilities.find(capability =>
    capability.resourceTypes.some(resourceType => resourceType.toLowerCase() === normalized)
  ) ?? null;
}

function stripParentQualifiedName(name, parentName) {
  const rawName = String(name ?? '');
  const rawParentName = String(parentName ?? '');
  if (!rawName || !rawParentName) return rawName;
  return rawName.startsWith(`${rawParentName}/`) ? rawName.slice(rawParentName.length + 1) : rawName;
}

/**
 * A provider route as every handler reads it: the namespace and type words in the spelling this code base uses,
 * whatever case they were sent in, and the type-words-first and parent-qualified shapes rewritten to alternate type
 * and name. Resource names are never changed. Null when the route names no provider.
 */
// The resources that attach to others. They are listed, because the name of a resource can also read `providers` or `Microsoft.x`.
const extensionTypes = new Set(['locks', 'roleassignments', 'roledefinitions', 'policyassignments', 'policydefinitions', 'policysetdefinitions', 'policyexemptions']
  .map(type => `microsoft.authorization/${type}`).concat('microsoft.eventgrid/eventsubscriptions', 'microsoft.insights/diagnosticsettings', 'microsoft.insights/metrics',
    'microsoft.policyinsights/policystates', 'microsoft.resources/tags'));

/** True where a section such as `providers/Microsoft.Authorization/locks/l` starts. A parent-qualified name before it can shift its place. */
export function startsExtension(parts, index) {
  return index + 2 < parts.length && parts[index].toLowerCase() === 'providers' && extensionTypes.has(`${parts[index + 1]}/${parts[index + 2]}`.toLowerCase());
}

export function normalizeProviderRoute(providerRoute) {
  // A namespace with a slash in it, which only a decoded %2F produces, names no provider.
  if (!providerRoute || String(providerRoute.providerNamespace).includes('/')) return null;
  const named = { ...providerRoute, providerNamespace: canonicalResourceType(providerRoute.providerNamespace).type };
  // Only the parent of an extension resource, which names a namespace such as Microsoft.Authorization, is reshaped: a parent and child with one name would swallow what follows them.
  const parts = String(named.typePath ?? '').split('/');
  const extension = parts.findIndex((_, i) => i > 1 && startsExtension(parts, i));
  const shaped = extension < 0 ? reshapeProviderRoute(named) : reshapeProviderRoute({ ...named, typePath: parts.slice(0, extension).join('/') });
  if (extension > 0) shaped.typePath = [shaped.typePath, ...parts.slice(extension)].join('/');
  if (!shaped.typePath) return canonicalProviderRoute(shaped).route;
  // An extension resource adds a `providers` section of its own to the path; each section is resolved by itself.
  const [, providerNamespace, ...path] = canonicalResourceId(`providers/${shaped.providerNamespace}/${shaped.typePath}`).split('/');
  return { ...shaped, providerNamespace, typePath: path.join('/') };
}

function reshapeProviderRoute(providerRoute) {
  if (!providerRoute?.typePath) return providerRoute;
  const parts = providerRoute.typePath.split('/');
  // A type word is recognised in any case; the route is written back with the spelling given here.
  const is = (index, word) => parts[index]?.toLowerCase() === word.toLowerCase();
  const lowered = parts.map(part => part.toLowerCase());
  const wordIndex = (word, from) => lowered.indexOf(word.toLowerCase(), from);
  // Where the child type word stands after a parent whose name starts at `nameAt`. The parent's name is one part, or
  // two when `qualifier` comes first, so there are two places to look. A place counts when what follows it is a child
  // list, one child name, or a child name behind its parents' names. If both count, the word as listed wins, then
  // the qualified reading. If neither does, the first match stands, as before.
  const childWordIndex = (word, nameAt, qualifier) => {
    const fits = at => {
      if (lowered[at] !== word.toLowerCase()) return false;
      const rest = parts.slice(at + 1);
      const parent = parts[at - 1];
      return rest.length <= 1 || (rest.length === 2 && rest[0] === parent) || (rest.length === 3 && rest[0] === qualifier && rest[1] === parent);
    };
    const plain = fits(nameAt + 1);
    const qualified = parts[nameAt] === qualifier && fits(nameAt + 2);
    if (plain && qualified) return parts[nameAt + 1] === word && parts[nameAt + 2] !== word ? nameAt + 1 : nameAt + 2;
    if (plain || qualified) return nameAt + (plain ? 1 : 2);
    return wordIndex(word, nameAt + 1);
  };
  // A namespace may be named like a type word, so `namespaces/Queues/x/y` can also be read as alternating type and
  // name. The words-first reading is taken for the word as listed, and in another case only when the first type word
  // is in another case too; never when the part after it is a listed child type.
  const wordsFirst = word => (parts[1] === word || (parts[0] !== 'namespaces' && is(1, word))) && !listedChild(parts[2]);
  const listedChild = word => canonicalResourceType(`${providerRoute.providerNamespace}/${parts[0]}/${word}`).known === 'exact';

  if (providerRoute.providerNamespace === 'Microsoft.Storage') {
    if (!is(0, 'storageAccounts')) return providerRoute;
    const normalizeStorageChild = (serviceType, childType) => {
      if (parts.length !== 6 || !is(1, serviceType) || !is(2, childType) || !parts[3] || !parts[4] || !parts[5]) return null;
      return {
        ...providerRoute,
        typePath: `storageAccounts/${parts[3]}/${serviceType}/${parts[4]}/${childType}/${parts[5]}`,
      };
    };
    return normalizeStorageChild('blobServices', 'containers')
      ?? normalizeStorageChild('queueServices', 'queues')
      ?? normalizeStorageChild('fileServices', 'shares')
      ?? normalizeStorageChild('tableServices', 'tables')
      ?? providerRoute;
  }

  if (providerRoute.providerNamespace === 'Microsoft.DocumentDB') {
    if (!is(0, 'databaseAccounts') || !parts[1]) return providerRoute;
    if (is(2, 'tables')) return providerRoute;
    if (is(2, 'sqlDatabases') && (parts.length === 6 || (parts.length === 8 && is(4, 'containers')))
        && is(parts.length - 2, 'throughputSettings') && is(parts.length - 1, 'default')) return providerRoute;
    if ((parts.length === 7 || parts.length === 8) && is(2, 'sqlDatabases')
        && is(4, 'containers') && ['storedProcedures', 'userDefinedFunctions', 'triggers'].some(child => is(6, child))) return providerRoute;
    const accountName = parts[1];
    const sqlDatabasesIndex = wordIndex('sqlDatabases', 2);
    if (sqlDatabasesIndex < 0) return providerRoute;
    const containersIndex = childWordIndex('containers', sqlDatabasesIndex + 1, accountName);
    const rawDatabaseName = parts
      .slice(sqlDatabasesIndex + 1, containersIndex < 0 ? parts.length : containersIndex)
      .join('/');
    const databaseName = stripParentQualifiedName(rawDatabaseName, accountName);
    if (!databaseName) return providerRoute;

    if (containersIndex < 0) {
      return {
        ...providerRoute,
        typePath: `databaseAccounts/${accountName}/sqlDatabases/${databaseName}`,
      };
    }

    const rawContainerName = parts.slice(containersIndex + 1).join('/');
    const containerName = stripParentQualifiedName(
      stripParentQualifiedName(rawContainerName, `${accountName}/${databaseName}`),
      databaseName,
    );
    if (!containerName) return providerRoute;
    return {
      ...providerRoute,
      typePath: `databaseAccounts/${accountName}/sqlDatabases/${databaseName}/containers/${containerName}`,
    };
  }

  if (providerRoute.providerNamespace === 'Microsoft.Cdn') {
    if (!is(0, 'profiles') || !parts[1]) return providerRoute;
    const profileName = parts[1];

    if (is(2, 'afdEndpoints') && parts[3]) {
      const routesIndex = childWordIndex('routes', 3, profileName);
      const rawEndpointName = parts.slice(3, routesIndex < 0 ? parts.length : routesIndex).join('/');
      const endpointName = stripParentQualifiedName(rawEndpointName, profileName);
      if (!endpointName) return providerRoute;
      if (routesIndex < 0) {
        return {
          ...providerRoute,
          typePath: `profiles/${profileName}/afdEndpoints/${endpointName}`,
        };
      }
      const rawRouteName = parts.slice(routesIndex + 1).join('/');
      const routeName = stripParentQualifiedName(rawRouteName, endpointName);
      if (!routeName) return providerRoute;
      return {
        ...providerRoute,
        typePath: `profiles/${profileName}/afdEndpoints/${endpointName}/routes/${routeName}`,
      };
    }

    if (is(2, 'endpoints') && parts[3]) {
      const endpointName = stripParentQualifiedName(parts.slice(3).join('/'), profileName);
      if (!endpointName) return providerRoute;
      return {
        ...providerRoute,
        typePath: `profiles/${profileName}/endpoints/${endpointName}`,
      };
    }

    if (is(2, 'originGroups') && parts[3]) {
      const originsIndex = childWordIndex('origins', 3, profileName);
      const rawOriginGroupName = parts.slice(3, originsIndex < 0 ? parts.length : originsIndex).join('/');
      const originGroupName = stripParentQualifiedName(rawOriginGroupName, profileName);
      if (!originGroupName) return providerRoute;
      if (originsIndex < 0) {
        return {
          ...providerRoute,
          typePath: `profiles/${profileName}/originGroups/${originGroupName}`,
        };
      }
      const rawOriginName = parts.slice(originsIndex + 1).join('/');
      const originName = stripParentQualifiedName(rawOriginName, originGroupName);
      if (!originName) return providerRoute;
      return {
        ...providerRoute,
        typePath: `profiles/${profileName}/originGroups/${originGroupName}/origins/${originName}`,
      };
    }

    if (is(2, 'securityPolicies') && parts[3]) {
      const securityPolicyName = stripParentQualifiedName(parts.slice(3).join('/'), profileName);
      if (!securityPolicyName) return providerRoute;
      return {
        ...providerRoute,
        typePath: `profiles/${profileName}/securityPolicies/${securityPolicyName}`,
      };
    }
  }

  if (providerRoute.providerNamespace === 'Microsoft.EventHub') {
    if (!is(0, 'namespaces') || !parts[1]) return providerRoute;

    if (parts.length === 4 && wordsFirst('eventhubs') && parts[2] && parts[3]) {
      return {
        ...providerRoute,
        typePath: `namespaces/${parts[2]}/eventhubs/${parts[3]}`,
      };
    }

    const namespaceName = parts[1];
    if (parts.length === 4 && is(2, 'eventhubs') && parts[3]) {
      return {
        ...providerRoute,
        typePath: `namespaces/${namespaceName}/eventhubs/${stripParentQualifiedName(parts[3], namespaceName)}`,
      };
    }

    if (parts.length === 5 && is(2, 'eventhubs') && !is(4, 'authorizationRules') && parts[3] && parts[4]) {
      return {
        ...providerRoute,
        typePath: `namespaces/${namespaceName}/eventhubs/${stripParentQualifiedName(`${parts[3]}/${parts[4]}`, namespaceName)}`,
      };
    }

    return providerRoute;
  }

  if (providerRoute.providerNamespace !== 'Microsoft.ServiceBus') return providerRoute;
  if (!is(0, 'namespaces') || !parts[1]) return providerRoute;

  if (parts.length === 4 && (wordsFirst('queues') || wordsFirst('topics')) && parts[2] && parts[3]) {
    return {
      ...providerRoute,
      typePath: `namespaces/${parts[2]}/${parts[1].toLowerCase()}/${parts[3]}`,
    };
  }

  if (parts.length === 6 && wordsFirst('topics') && is(2, 'subscriptions') && parts[3] && parts[4] && parts[5]) {
    return {
      ...providerRoute,
      typePath: `namespaces/${parts[3]}/topics/${parts[4]}/subscriptions/${parts[5]}`,
    };
  }

  const namespaceName = parts[1];

  if (parts.length === 4 && is(2, 'queues') && parts[3]) {
    return {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}/queues/${stripParentQualifiedName(parts[3], namespaceName)}`,
    };
  }

  if (is(4, 'authorizationRules') && (is(2, 'queues') || is(2, 'topics'))) return providerRoute;

  if (parts.length === 5 && is(2, 'queues') && parts[3] && parts[4]) {
    return {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}/queues/${stripParentQualifiedName(`${parts[3]}/${parts[4]}`, namespaceName)}`,
    };
  }

  if (parts.length === 4 && is(2, 'topics') && parts[3]) {
    return {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}/topics/${stripParentQualifiedName(parts[3], namespaceName)}`,
    };
  }

  if (parts.length === 5 && is(2, 'topics') && parts[3] && parts[4]) {
    return {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}/topics/${stripParentQualifiedName(`${parts[3]}/${parts[4]}`, namespaceName)}`,
    };
  }

  if (parts.length === 6 && is(2, 'topics') && is(4, 'subscriptions') && parts[3] && parts[5]) {
    const topicName = stripParentQualifiedName(parts[3], namespaceName);
    return {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}/topics/${topicName}/subscriptions/${stripParentQualifiedName(parts[5], topicName)}`,
    };
  }

  // Seven parts ending `subscriptions/<name>/rules` already alternate: a subscription's rule list, whatever the subscription is named.
  if (parts.length === 7 && is(2, 'topics') && !(is(4, 'subscriptions') && is(6, 'rules')) && is(5, 'subscriptions') && parts[3] && parts[4] && parts[6]) {
    const topicName = stripParentQualifiedName(`${parts[3]}/${parts[4]}`, namespaceName);
    return {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}/topics/${topicName}/subscriptions/${stripParentQualifiedName(parts[6], topicName)}`,
    };
  }

  return providerRoute;
}

export function parentRoute(providerRoute) {
  const parts = providerRoute.typePath.split('/');
  if (parts.length <= 2) return null;
  return {
    ...providerRoute,
    typePath: parts.slice(0, -2).join('/'),
  };
}

export function nearestCapabilityParentRoute(providerRoute) {
  const parts = providerRoute.typePath.split('/');
  let length = parts.length % 2 === 1 ? parts.length - 1 : parts.length - 2;
  for (; length >= 2; length -= 2) {
    const type = `${providerRoute.providerNamespace}/${parts.slice(0, length).filter((_, index) => index % 2 === 0).join('/')}`;
    if (exactCapabilityForResourceType(type)) {
      return {
        ...providerRoute,
        typePath: parts.slice(0, length).join('/'),
      };
    }
  }
  return null;
}

export function isCollectionRoute(providerRoute) {
  return providerRoute.typePath.split('/').length % 2 === 1;
}

export function storageAccountParentRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Storage') return null;
  const parts = providerRoute.typePath.split('/');
  const index = parts.indexOf('storageAccounts');
  if (index < 0 || !parts[index + 1]) return null;
  return {
    ...providerRoute,
    typePath: `storageAccounts/${parts[index + 1]}`,
  };
}

export function apiManagementProductApiLinkedApiRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ApiManagement') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 6) return null;
  if (parts[0] !== 'service' || parts[2] !== 'products' || parts[4] !== 'apis') return null;
  if (!parts[1] || !parts[3] || !parts[5]) return null;
  return {
    ...providerRoute,
    typePath: `service/${parts[1]}/apis/${parts[5]}`,
  };
}

export function eventGridTopicListKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.EventGrid') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'topics' || parts[2].toLowerCase() !== 'listkeys') return null;
  return {
    ...providerRoute,
    typePath: `topics/${parts[1]}`,
  };
}

// POST actions served from the resource ID: registry listCredentials and Cosmos DB account key and connection string lists.
export function resourceListActionRoute(providerRoute) {
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3) return null;
  const type = `${providerRoute.providerNamespace}/${parts[0]}`.toLowerCase(), action = parts[2].toLowerCase();
  const actions = { 'microsoft.containerregistry/registries': ['listcredentials'],
    'microsoft.documentdb/databaseaccounts': ['listkeys', 'readonlykeys', 'listconnectionstrings'] }[type];
  if (!actions?.includes(action)) return null;
  return { route: { ...providerRoute, typePath: `${parts[0]}/${parts[1]}` }, action };
}

export function cognitiveServicesAccountListKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.CognitiveServices') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'accounts' || parts[2].toLowerCase() !== 'listkeys') return null;
  return { ...providerRoute, typePath: `accounts/${parts[1]}` };
}

// listAdminKeys, regenerateAdminKey/{primary|secondary}, listQueryKeys, createQueryKey/{name}, deleteQueryKey/{key}.
export function searchServiceKeyRoute(providerRoute) {
  if (providerRoute.providerNamespace?.toLowerCase() !== 'microsoft.search') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts[0]?.toLowerCase() !== 'searchservices' || parts.length < 3 || parts.length > 4) return null;
  const action = parts[2].toLowerCase();
  if (!['listadminkeys', 'regenerateadminkey', 'listquerykeys', 'createquerykey', 'deletequerykey'].includes(action)) return null;
  if ((parts.length === 4) !== ['regenerateadminkey', 'createquerykey', 'deletequerykey'].includes(action)) return null;
  return { route: { ...providerRoute, typePath: `searchServices/${parts[1]}` }, action, argument: parts[3] === undefined ? null : decodeURIComponent(parts[3]) };
}

export function storageAccountListKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Storage') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'storageAccounts' || parts[2].toLowerCase() !== 'listkeys') return null;
  return {
    ...providerRoute,
    typePath: `storageAccounts/${parts[1]}`,
  };
}

export function storageAccountListSasRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Storage') return null;
  const [type, name, action, ...rest] = providerRoute.typePath.split('/');
  if (rest.length || type !== 'storageAccounts' || !['listaccountsas', 'listservicesas'].includes(action?.toLowerCase())) return null;
  return { route: { ...providerRoute, typePath: `storageAccounts/${name}` }, service: action.toLowerCase() === 'listservicesas' };
}

// Workspace tables still use ParentResourceNotFound. Topic extension subscriptions
// have their own handler and are distinct from direct children of the topic.
export function monitorParentReadRoute(route, resourceType, apiVersion) {
  const topic = /^Microsoft\.EventGrid\/topics\/(eventSubscriptions|privateEndpointConnections|privateLinkResources)$/i.test(resourceType)
    && ['2021-12-01', '2022-06-15', '2025-02-15'].includes(apiVersion);
  const workspace = /^Microsoft\.OperationalInsights\/workspaces\/(features|savedSearches)$/i.test(resourceType)
    && ['2023-09-01', '2025-02-01', '2025-07-01', '2026-03-01'].includes(apiVersion);
  if (!topic && !workspace) return null;
  return { ...route, typePath: route.typePath.split('/').slice(0, 2).join('/') };
}

export function operationalInsightsWorkspaceSharedKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.OperationalInsights') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'workspaces' || parts[2].toLowerCase() !== 'sharedkeys') return null;
  return {
    ...providerRoute,
    typePath: `workspaces/${parts[1]}`,
  };
}

export function serviceBusNamespaceAuthorizationRuleListKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ServiceBus') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length < 5 || parts[0] !== 'namespaces' || !parts[1]) return null;
  const authorizationIndex = parts.findIndex((part, index) => index > 1 && part.toLowerCase() === 'authorizationrules');
  if (authorizationIndex !== 2 || parts.at(-1)?.toLowerCase() !== 'listkeys') return null;
  const namespaceName = parts[1];
  const rawAuthorizationRuleName = parts.slice(authorizationIndex + 1, -1).join('/');
  if (!rawAuthorizationRuleName) return null;
  const authorizationRuleName = rawAuthorizationRuleName.startsWith(`${namespaceName}/`)
    ? rawAuthorizationRuleName.slice(namespaceName.length + 1)
    : rawAuthorizationRuleName;
  if (!authorizationRuleName) return null;
  return {
    namespaceRoute: {
      ...providerRoute,
      typePath: `namespaces/${namespaceName}`,
    },
    authorizationRuleRoute: {
      subscriptionId: providerRoute.subscriptionId,
      resourceGroupName: providerRoute.resourceGroupName,
      providerNamespace: providerRoute.providerNamespace,
      typePath: `namespaces/${namespaceName}/AuthorizationRules/${authorizationRuleName}`,
    },
    namespaceName,
    authorizationRuleName,
  };
}

export function scopedDiagnosticSettingsRoute(providerRoute) {
  const match = /^(.+)\/providers\/Microsoft\.Insights\/diagnosticSettings(?:\/([^/]+))?\/?$/i.exec(providerRoute.typePath);
  if (!match) return null;
  const [, scopeTypePath, diagnosticName] = match;
  return {
    collection: !diagnosticName,
    scopeRoute: {
      ...providerRoute,
      typePath: scopeTypePath,
    },
    diagnosticRoute: {
      subscriptionId: providerRoute.subscriptionId,
      resourceGroupName: providerRoute.resourceGroupName,
      providerNamespace: 'Microsoft.Insights',
      typePath: `diagnosticSettings/${diagnosticName}`,
    },
  };
}

export function scopedEventGridEventSubscriptionRoute(providerRoute) {
  const marker = '/providers/microsoft.eventgrid/eventsubscriptions/';
  const index = providerRoute.typePath.toLowerCase().indexOf(marker);
  if (index < 0) return null;
  const scopeTypePath = providerRoute.typePath.slice(0, index);
  const subscriptionName = providerRoute.typePath.slice(index + marker.length);
  if (!scopeTypePath || !/^[^/]+(?:\/getFullUrl)?$/i.test(subscriptionName)) return null;
  return {
    scopeRoute: {
      ...providerRoute,
      typePath: scopeTypePath,
    },
    subscriptionRoute: {
      subscriptionId: providerRoute.subscriptionId,
      resourceGroupName: providerRoute.resourceGroupName,
      providerNamespace: 'Microsoft.EventGrid',
      typePath: `eventSubscriptions/${subscriptionName}`,
    },
  };
}

export function scopedRoleAssignmentRoute(providerRoute) {
  const marker = '/providers/microsoft.authorization/roleassignments/';
  const index = providerRoute.typePath.toLowerCase().indexOf(marker);
  if (index < 0) return null;
  const scopeTypePath = providerRoute.typePath.slice(0, index);
  const name = providerRoute.typePath.slice(index + marker.length);
  if (!scopeTypePath || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(name)) return null;
  return { scopeRoute: { ...providerRoute, typePath: scopeTypePath },
    assignmentRoute: { subscriptionId: providerRoute.subscriptionId, resourceGroupName: providerRoute.resourceGroupName,
      providerNamespace: 'Microsoft.Authorization', typePath: `roleAssignments/${name}` } };
}

/** Role assignments at, above and below a scope. Returns null for a $filter this list does not implement. */
export function listRoleAssignments(store, scope, filter) {
  let atScope = false, principal = null;
  const text = String(filter ?? '').trim();
  for (const clause of text ? text.split(/\s+and\s+/i) : []) {
    const byPrincipal = /^principalId\s+eq\s+'([^']+)'$/i.exec(clause);
    if (byPrincipal && !principal) principal = byPrincipal[1].toLowerCase();
    else if (/^atScope\(\)$/i.test(clause) && !atScope) atScope = true;
    else return null;
  }
  const base = scope.toLowerCase();
  return store.resources.ofType('Microsoft.Authorization/roleAssignments').filter(item => {
    const id = item.id.toLowerCase(), assigned = id.slice(0, id.lastIndexOf('/providers/microsoft.authorization/roleassignments/'));
    return (within(base, assigned) || !atScope && within(assigned, base))
      && (!principal || String(item.properties?.principalId).toLowerCase() === principal);
  });
}

export function aksCredentialActionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ContainerService') return null;
  const parts = providerRoute.typePath.split('/');
  const action = parts[2]?.toLowerCase();
  if (parts.length !== 3 || parts[0] !== 'managedClusters') return null;
  if (!['listclusterusercredential', 'listclusteradmincredential'].includes(action)) return null;
  return {
    route: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}`,
    },
    role: action === 'listclusteradmincredential' ? 'admin' : 'user',
  };
}

export function aksManagedClusterActionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ContainerService') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'managedClusters') return null;
  const action = parts[2]?.toLowerCase();
  if (!['resetserviceprincipalprofile', 'rotateclustercertificates'].includes(action)) return null;
  return {
    route: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}`,
    },
    action,
  };
}

export function aksUpgradeProfileRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ContainerService') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 4 || parts[0] !== 'managedClusters' || parts[2].toLowerCase() !== 'upgradeprofiles' || parts[3].toLowerCase() !== 'default') return null;
  return {
    route: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}`,
    },
  };
}

export function aksAgentPoolActionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ContainerService') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'managedClusters' || parts[2] !== 'agentPools') return null;
  const action = parts[4]?.toLowerCase();
  if (action !== 'upgradenodeimageversion') return null;
  return {
    clusterRoute: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}`,
    },
    agentPoolRoute: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}/agentPools/${parts[3]}`,
    },
    poolName: parts[3],
    action,
  };
}

export function aksRunCommandRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ContainerService') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'managedClusters' || parts[2].toLowerCase() !== 'runcommand') return null;
  return {
    route: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}`,
    },
  };
}

export function aksCommandResultRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.ContainerService') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 4 || parts[0] !== 'managedClusters' || parts[2] !== 'commandResults' || !parts[3]) return null;
  return {
    route: {
      ...providerRoute,
      typePath: `managedClusters/${parts[1]}`,
    },
    commandId: parts[3],
  };
}

export function metricAlertStatusRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Insights') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'metricAlerts' || parts[2].toLowerCase() !== 'status') return null;
  return {
    alertRoute: {
      ...providerRoute,
      typePath: `metricAlerts/${parts[1]}`,
    },
    alertName: parts[1],
  };
}

export function metricQueryExtensionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Insights') return null;
  const parts = providerRoute.typePath.split('/');
  const extensionIndex = parts.findIndex((part, index) =>
    index > 0
    && part.toLowerCase() === 'providers'
    && parts[index + 1]?.toLowerCase() === 'microsoft.insights'
    && parts[index + 2]?.toLowerCase() === 'metrics'
  );
  if (extensionIndex < 0) return null;
  return {
    scopeRoute: {
      ...providerRoute,
      providerNamespace: providerRoute.providerNamespace,
      typePath: parts.slice(0, extensionIndex).join('/'),
    },
  };
}

export function webHostListKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'sites' || parts[2] !== 'host' || parts[3].toLowerCase() !== 'default' || parts[4].toLowerCase() !== 'listkeys') return null;
  return {
    ...providerRoute,
    typePath: `sites/${parts[1]}`,
  };
}

export function webFunctionListKeysRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'sites' || parts[2] !== 'functions' || parts[4].toLowerCase() !== 'listkeys') return null;
  return {
    appRoute: {
      ...providerRoute,
      typePath: `sites/${parts[1]}`,
    },
    functionRoute: {
      ...providerRoute,
      typePath: `sites/${parts[1]}/functions/${parts[3]}`,
    },
    appName: parts[1],
    functionName: parts[3],
  };
}

export function webFunctionListSecretsRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'sites' || parts[2] !== 'functions' || parts[4].toLowerCase() !== 'listsecrets') return null;
  return {
    appRoute: {
      ...providerRoute,
      typePath: `sites/${parts[1]}`,
    },
    functionRoute: {
      ...providerRoute,
      typePath: `sites/${parts[1]}/functions/${parts[3]}`,
    },
    appName: parts[1],
    functionName: parts[3],
  };
}

export function webSyncFunctionTriggersRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'sites' || parts[2].toLowerCase() !== 'syncfunctiontriggers') return null;
  return {
    ...providerRoute,
    typePath: `sites/${parts[1]}`,
    appName: parts[1],
  };
}

export function webListSyncFunctionTriggerStatusRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'sites' || parts[2].toLowerCase() !== 'listsyncfunctiontriggerstatus') return null;
  return {
    ...providerRoute,
    typePath: `sites/${parts[1]}`,
    appName: parts[1],
  };
}

export function workflowTriggerRunRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'workflows' || parts[2] !== 'triggers' || parts[4].toLowerCase() !== 'run') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    triggerName: parts[3],
  };
}

export function workflowTriggerReadRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 4 || parts[0] !== 'workflows' || parts[2] !== 'triggers') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    triggerName: parts[3],
  };
}

export function workflowTriggerActionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'workflows' || parts[2] !== 'triggers') return null;
  const action = parts[4].toLowerCase();
  if (!['listcallbackurl', 'reset'].includes(action)) return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    triggerName: parts[3],
    action,
  };
}

export function workflowTriggerHistoriesRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'workflows' || parts[2] !== 'triggers' || parts[4] !== 'histories') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    triggerName: parts[3],
  };
}

export function workflowTriggerHistoryItemRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 6 || parts[0] !== 'workflows' || parts[2] !== 'triggers' || parts[4] !== 'histories') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    triggerName: parts[3],
    historyName: parts[5],
  };
}

export function workflowTriggerHistoryActionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 7 || parts[0] !== 'workflows' || parts[2] !== 'triggers' || parts[4] !== 'histories') return null;
  const action = parts[6].toLowerCase();
  if (action !== 'resubmit') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    triggerName: parts[3],
    historyName: parts[5],
    action,
  };
}

export function workflowRunRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 4 || parts[0] !== 'workflows' || parts[2] !== 'runs') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    runId: parts[3],
  };
}

export function workflowRunActionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'workflows' || parts[2] !== 'runs') return null;
  const action = parts[4].toLowerCase();
  if (action !== 'cancel') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    runId: parts[3],
    action,
  };
}

export function workflowRunActionsCollectionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'workflows' || parts[2] !== 'runs' || parts[4] !== 'actions') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    runId: parts[3],
  };
}

export function workflowRunActionItemRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 6 || parts[0] !== 'workflows' || parts[2] !== 'runs' || parts[4] !== 'actions') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
    runId: parts[3],
    actionName: parts[5],
  };
}

export function workflowRunsCollectionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Logic') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0] !== 'workflows' || parts[2] !== 'runs') return null;
  return {
    workflowRoute: {
      ...providerRoute,
      typePath: `workflows/${parts[1]}`,
    },
    workflowName: parts[1],
  };
}

export function dataMigrationTaskCollectionRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.DataMigration') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 5 || parts[0] !== 'services' || parts[2] !== 'projects' || parts[4] !== 'tasks') return null;
  return {
    projectRoute: {
      ...providerRoute,
      typePath: `services/${parts[1]}/projects/${parts[3]}`,
    },
    serviceName: parts[1],
    projectName: parts[3],
  };
}

export function dataMigrationTaskItemRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.DataMigration') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 6 || parts[0] !== 'services' || parts[2] !== 'projects' || parts[4] !== 'tasks') return null;
  return {
    projectRoute: {
      ...providerRoute,
      typePath: `services/${parts[1]}/projects/${parts[3]}`,
    },
    taskRoute: {
      ...providerRoute,
      typePath: `services/${parts[1]}/projects/${parts[3]}/tasks/${parts[5]}`,
    },
    serviceName: parts[1],
    projectName: parts[3],
    taskName: parts[5],
  };
}

export function dataMigrationTaskCommandRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.DataMigration') return null;
  const parts = providerRoute.typePath.split('/');
  if (
    parts.length !== 7
    || parts[0] !== 'services'
    || parts[2] !== 'projects'
    || parts[4] !== 'tasks'
    || parts[6].toLowerCase() !== 'command'
  ) return null;
  return {
    taskRoute: {
      ...providerRoute,
      typePath: `services/${parts[1]}/projects/${parts[3]}/tasks/${parts[5]}`,
    },
    serviceName: parts[1],
    projectName: parts[3],
    taskName: parts[5],
  };
}

export function functionAppPropertiesError(properties) {
  if (properties !== undefined && !isPlainObject(properties)) return 'Function App properties must be an object.';
  if (properties?.reserved != null && typeof properties.reserved !== 'boolean') return 'Function App properties.reserved must be a boolean.';
}

/** Whether an app that names no plan can be given one. Anything else gets the answer for a missing plan. */
export function canTakePlan(body, isDeferred = () => false) {
  const object = value => value == null || isPlainObject(value) || isDeferred(value);
  const list = value => value == null || Array.isArray(value) && value.every(isPlainObject) || isDeferred(value);
  const { identity } = body, config = body.properties?.siteConfig;
  return object(identity) && ['undefined', 'string'].includes(typeof identity?.type) && object(identity?.userAssignedIdentities)
    && object(config) && list(config?.appSettings) && list(config?.connectionStrings);
}

/** The kind of a site that names none: the one it has, or a web app for the operating system of its plan. */
export const missingSiteKind = (site, plan) => site?.kind ?? (plan?.properties?.reserved === true ? 'app,linux' : 'app');

export function regionalFunctionPlan(providerRoute, body, isDeferred) {
  const kinds = typeof body?.kind === 'string' ? body.kind.toLowerCase().split(',').map(part => part.trim()) : [];
  if (kinds.includes('functionapp') && (kinds.includes('linux') || [undefined, null, false].includes(body.properties?.reserved) || isDeferred?.(body.properties?.reserved))
    && [undefined, null, ''].includes(body.properties?.serverFarmId)
    && (body.properties === undefined || isPlainObject(body.properties))
    && canTakePlan(body, isDeferred)
    && typeof body.location === 'string' && /^\s*[a-z][a-z0-9\s]*$/i.test(body.location)) {
    const linux = kinds.includes('linux'), short = body.location.replace(/\s/g, '').toLowerCase();
    const region = (regionCatalog().find(({ name }) => name === short)?.displayName ?? body.location).replace(/\s/g, '');
    const planRoute = { ...providerRoute, typePath: `serverfarms/${region}${linux ? 'LinuxDynamic' : ''}Plan` };
    const id = `/subscriptions/${planRoute.subscriptionId}/resourceGroups/${planRoute.resourceGroupName}/providers/Microsoft.Web/${planRoute.typePath}`;
    return { linux, short, planRoute, id };
  }
  return null;
}

export function serverFarmRouteFromId(serverFarmId) {
  const raw = String(serverFarmId ?? '').split('/').filter(Boolean).map(segment => decodeURIComponent(segment));
  const lower = raw.map(segment => segment.toLowerCase());
  const subscriptionIndex = lower.indexOf('subscriptions');
  const resourceGroupIndex = lower.indexOf('resourcegroups');
  const providersIndex = lower.indexOf('providers', resourceGroupIndex + 2);
  const serverFarmsIndex = lower.indexOf('serverfarms', providersIndex + 2);
  if (
    subscriptionIndex < 0
    || resourceGroupIndex < 0
    || providersIndex < 0
    || serverFarmsIndex < 0
    || lower[providersIndex + 1] !== 'microsoft.web'
    || !raw[subscriptionIndex + 1]
    || !raw[resourceGroupIndex + 1]
    || !raw[serverFarmsIndex + 1]
  ) {
    return null;
  }
  return {
    subscriptionId: raw[subscriptionIndex + 1],
    resourceGroupName: raw[resourceGroupIndex + 1],
    providerNamespace: 'Microsoft.Web',
    typePath: `serverfarms/${raw[serverFarmsIndex + 1]}`,
  };
}

export function providerRouteFromResourceId(resourceId) {
  const raw = String(resourceId ?? '').split('/').filter(Boolean).map(segment => decodeURIComponent(segment));
  const lower = raw.map(segment => segment.toLowerCase());
  const subscriptionIndex = lower.indexOf('subscriptions');
  const resourceGroupIndex = lower.indexOf('resourcegroups');
  const providersIndex = lower.indexOf('providers');
  if (
    subscriptionIndex < 0
    || resourceGroupIndex < 0
    || providersIndex < 0
    || !raw[subscriptionIndex + 1]
    || !raw[resourceGroupIndex + 1]
    || !raw[providersIndex + 1]
  ) {
    return null;
  }
  return {
    subscriptionId: raw[subscriptionIndex + 1],
    resourceGroupName: raw[resourceGroupIndex + 1],
    providerNamespace: raw[providersIndex + 1],
    typePath: raw.slice(providersIndex + 2).join('/'),
  };
}

export function parseSubscriptionDeploymentRoute(pathname) {
  const raw = segments(pathname);
  const lower = raw.map(segment => segment.toLowerCase());
  if (lower[0] !== 'subscriptions' || !raw[1]) return null;
  if (lower[2] !== 'providers' || lower[3] !== 'microsoft.resources' || lower[4] !== 'deployments' || !raw[5]) return null;
  return {
    subscriptionId: raw[1],
    deploymentName: raw[5],
  };
}

export function parseResourceGroupDeploymentRoute(pathname) {
  const rgRoute = parseResourceGroupRoute(pathname);
  if (!rgRoute || !rgRoute.resourceGroupName) return null;
  const lowerRest = rgRoute.rest.map(segment => segment.toLowerCase());
  if (lowerRest[0] !== 'providers' || lowerRest[1] !== 'microsoft.resources' || lowerRest[2] !== 'deployments' || !rgRoute.rest[3]) return null;
  return {
    subscriptionId: rgRoute.subscriptionId,
    resourceGroupName: rgRoute.resourceGroupName,
    deploymentName: rgRoute.rest[3],
  };
}

export function splitArmArgs(text) {
  const args = [];
  let start = 0, depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\'' || char === '"') {
      const end = text.indexOf(char, index + 1);
      if (end < 0) break;
      index = end;
    } else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) {
      args.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last) args.push(last);
  return args;
}

export function unquoteArm(text) {
  const trimmed = String(text).trim();
  // Inside a single-quoted ARM string literal, '' is an escaped single quote.
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return textReplace(trimmed.slice(1, -1), "''", "'");
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  return trimmed;
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parameterTypeMatches(type, value) {
  switch (type.toLowerCase()) {
    case 'string': case 'securestring': return typeof value === 'string';
    case 'int': return Number.isSafeInteger(value);
    case 'bool': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': case 'secureobject': return isPlainObject(value);
    default: return false;
  }
}
const expectedJTokenTypes = type => ({ string: 'String, Uri', securestring: 'String, Uri', int: 'Integer', bool: 'Boolean', array: 'Array', object: 'Object', secureobject: 'Object' })[type.toLowerCase()] ?? type;
const actualJTokenType = value => value === null ? 'Null' : Array.isArray(value) ? 'Array' : typeof value === 'string' ? 'String' : typeof value === 'boolean' ? 'Boolean'
  : Number.isInteger(value) ? 'Integer' : typeof value === 'number' ? 'Float' : 'Object';

/**
 * The supplied parameter entries under the names the template declares. Parameter names match without regard to
 * case, and a null value is the same as no value: the parameter takes its default.
 */
export function suppliedParameters(template, supplied) {
  const declared = isPlainObject(template?.parameters) ? Object.keys(template.parameters) : [];
  const entries = {};
  step(Math.floor(Object.keys(isPlainObject(supplied) ? supplied : {}).length * declared.length / 8));
  for (const [name, entry] of Object.entries(isPlainObject(supplied) ? supplied : {})) {
    if (isPlainObject(entry) && Object.hasOwn(entry, 'value') && (entry.value === null || entry.value === undefined)) {
      if (declared.some(key => key.toLowerCase() === name.toLowerCase())) continue;
    }
    const key = declared.includes(name) ? name : declared.find(candidate => candidate.toLowerCase() === name.toLowerCase()) ?? name;
    // An exact match wins over one that differs in case.
    if (key !== name && Object.hasOwn(entries, key)) continue;
    entries[key] = entry;
  }
  return entries;
}

/** What a `$ref` names below the `definitions` of its template, or null. */
export function templateDefinition(template, reference, { metered = true } = {}) {
  if (!reference.startsWith('#/definitions/')) return null;
  if (metered) step(reference.length);
  let target = template;
  for (const segment of reference.slice(2).split('/')) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    // The parts of a tuple are in an array.
    if (target === null || typeof target !== 'object' || !Object.hasOwn(target, key)) return null;
    target = target[key];
  }
  return isPlainObject(target) ? target : null;
}

/**
 * The declaration of a parameter or output with the type that its `$ref` names below `definitions` filled in, or null when nothing
 * is there. What the parameter says itself goes before what the type says.
 */
export function parameterDeclaration(template, definition) {
  const seen = new Set();
  let declared = definition;
  while (isPlainObject(declared) && declared.type === undefined && typeof declared.$ref === 'string') {
    const { $ref: reference, ...own } = declared;
    const target = seen.has(reference) ? null : templateDefinition(template, reference);
    if (!target) return null;
    seen.add(reference);
    declared = { ...target, ...own };
    step(1 + Object.keys(declared).length);
  }
  return isPlainObject(declared) && typeof declared.type === 'string' && declared.type ? declared : null;
}

/**
 * The first way the supplied parameter values break the template's declarations, or null. `at` is the path of
 * the violation below the template (Azure gives none for an undeclared parameter); `valueOf` gives the value a
 * declared parameter ends up with; without it only the presence of values is checked.
 */
export function templateParameterViolation(template, supplied, valueOf, inherited = {}) {
  const definitions = template?.parameters ?? {};
  if (!isPlainObject(definitions) || !isPlainObject(supplied)) return { message: 'Template parameters must be objects.', at: 'parameters' };
  supplied = suppliedParameters(template, supplied);
  const undeclared = Object.keys(supplied).filter(name => !Object.hasOwn(definitions, name));
  if (undeclared.length) {
    return { message: `The template parameters '${undeclared.join(', ')}' in the parameters file are not valid; they are not present in the original template and can therefore not be provided at deployment time. The only supported parameters for this template are '${Object.keys(definitions).join(', ')}'. Please see https://aka.ms/arm-pass-parameter-values for usage details.`, at: '' };
  }
  for (const [name, own] of Object.entries(definitions)) {
    const at = `parameters.${name}`;
    const definition = parameterDeclaration(template, own);
    if (!definition) {
      return typeof own?.$ref === 'string' && own.type === undefined
        ? { message: `The type '${own.$ref}' of parameter '${name}' is not defined in the template.`, at: `${at}.$ref` }
        : { message: `Parameter '${name}' requires a type.`, at };
    }
    const given = Object.hasOwn(supplied, name);
    if (given && (!isPlainObject(supplied[name]) || !Object.hasOwn(supplied[name], 'value'))) {
      return { message: 'Only inline parameter values are currently validated.', at, unsupported: true };
    }
    const nullable = definition.nullable === true;
    if (!given && !Object.hasOwn(definition, 'defaultValue') && !Object.hasOwn(inherited, name)) {
      if (nullable) continue;
      return { message: `The value for the template parameter '${name}' is not provided. Please see https://aka.ms/arm-create-parameter-file for usage details.`, at };
    }
    if (!valueOf) continue;
    const value = valueOf(name, definition);
    if ((nullable && value === null) || isDeferredArmReference(value)) continue;
    if (!parameterTypeMatches(definition.type, value)) {
      return { message: `Template parameter JToken type is not valid. Expected '${expectedJTokenTypes(definition.type)}'. Actual '${actualJTokenType(value)}'. Please see https://aka.ms/arm-pass-parameter-values for usage details.`, at: `${at}.type` };
    }
    const candidates = definition.type.toLowerCase() === 'array' ? value : [value];
    if (Array.isArray(definition.allowedValues)) { examined(candidates); step(candidates.length * examined(definition.allowedValues).length / 4); }
    if (definition.allowedValues !== undefined && (!Array.isArray(definition.allowedValues) || !candidates.every(candidate => definition.allowedValues.some(item => isDeepStrictEqual(item, candidate))))) {
      return { message: `The value for parameter '${name}' is not in its allowed values.`, at };
    }
    for (const [constraint, actual, predicate] of [
      ['minLength', value?.length, (a, b) => a >= b], ['maxLength', value?.length, (a, b) => a <= b],
      ['minValue', value, (a, b) => a >= b], ['maxValue', value, (a, b) => a <= b],
    ]) {
      if (Object.hasOwn(definition, constraint) && (!Number.isSafeInteger(definition[constraint]) || !predicate(actual, definition[constraint]))) {
        return { message: `The value for parameter '${name}' does not satisfy ${constraint}.`, at };
      }
    }
  }
  return null;
}

// The caller of a deployment travels with the parameters under a key that no template can name.
export const deployerKey = Symbol('deployer');
/** A Map in which each pass over a template for one answer finds what newGuid() and utcNow() gave before. It has a Map for each parameter and for each nested deployment. */
export const generatedKey = Symbol('generated');
// Set while the default of a parameter is evaluated: { made, calls }, its values and how many it has asked for.
const defaultKey = Symbol('default');
const mapIn = (map, key) => {
  if (!map.has(key)) map.set(key, new Map());
  return map.get(key);
};
function generated({ [defaultKey]: place }, call, make) {
  if (!place.made) return make();
  const key = JSON.stringify([place.calls += 1, ...call]);
  if (!place.made.has(key)) place.made.set(key, make());
  return place.made.get(key);
}
// So does the check of what the template reads: (resource ID, action) => throws when the caller may not.
export const guardKey = Symbol('guard');
export const previewTemplateKey = Symbol('previewTemplate');

/** What an inner template or a template function sees of its surroundings: the deployment, not its parameters and variables. */
function scopeOf(context) {
  return { ...Object.fromEntries(Object.entries(context).filter(([key]) => key.startsWith('__') && key !== '__variables')), [deployerKey]: context[deployerKey], [guardKey]: context[guardKey], [previewTemplateKey]: context[previewTemplateKey], [generatedKey]: context[generatedKey], [defaultKey]: context[defaultKey] };
}

/** A field that Azure needs before a deployment starts, so before a resource can be read. */
function startValue(value, field) {
  if (!isDeferredArmReference(value) && !hasDeferredExpression(value)) return value;
  throw templateError(`A template resource cannot use reference() or a list function in its ${field}, because the value is needed before the deployment starts.`);
}

/** Templates and parameters behind a link are never fetched, for a deployment or for a nested one. */
export function refuseLinks(properties) {
  if (!properties?.templateLink && !properties?.parametersLink) return;
  throw Object.assign(new Error('GlobalStack does not fetch templateLink or parametersLink. Put the template and its parameters in the request.'),
    { status: 501, code: 'GlobalStackDeploymentNotImplemented' });
}

/** The resource group that a nested deployment writes to, or null when that is the subscription itself. */
export function nestedResourceGroup(resource, context) {
  const [scope, subscriptionId, resourceGroup] = ['scope', 'subscriptionId', 'resourceGroup'].map(field => startValue(evaluateArmValue(resource[field], context), field));
  if (!scope && !subscriptionId) return resourceGroup || context.__targetGroupName;
  const [, subscription, group] = !scope ? [scope, subscriptionId, resourceGroup]
    : !subscriptionId && !resourceGroup && /^\/subscriptions\/([^/]+)(?:\/resourceGroups\/([^/]+))?\/?$/i.exec(scope) || [];
  if (String(subscription).toLowerCase() === context.__subscriptionId.toLowerCase()) return group || null;
  throw Object.assign(new Error(`A nested deployment can only target the subscription of its parent or a resource group in it, not '${scope || subscriptionId}'.`),
    { status: 501, code: 'GlobalStackUnsupportedResourceScope' });
}

/**
 * What a nested template sees: the deployment or, with the outer scope, also the parameters, variables and resource group of its parent.
 * With the inner scope the caller sets the resource group, which is the target.
 * It refuses options that do not work here. They hold no unknown value, so such an error is `certain` before the deployment starts.
 */
export function nestedScope(resource, context) {
  const { mode, expressionEvaluationOptions: options } = resource.properties ?? {};
  const scope = String(options?.scope).toLowerCase(), symbolic = String(context.__languageVersion).startsWith('2.');
  refuseLinks(resource.properties);
  if (Object.hasOwn(resource.properties ?? {}, 'onErrorDeployment') || (typeof mode === 'string' && mode.toLowerCase() === 'complete')) {
    throw Object.assign(new Error('Nested deployment rollback and Complete mode are not implemented.'), { status: 501, code: 'GlobalStackDeploymentNotImplemented' });
  }
  const wrong = symbolic && scope === 'outer' ? "Template language version '2.0' does not support 'Outer' expression evaluation."
    : mode !== undefined && (typeof mode !== 'string' || mode.toLowerCase() !== 'incremental') ? 'Invalid nested deployment mode.' : null;
  if (wrong) throw Object.assign(templateError(wrong), { certain: true });
  if (!symbolic && scope !== 'inner') return context;
  const { __resourceGroupName, ...inner } = scopeOf(context);
  return inner;
}

export function parameterContext(template, deploymentParameters = {}, inherited = {}) {
  inherited[previewTemplateKey]?.(template);
  const made = inherited[generatedKey] && mapIn(inherited[generatedKey], `deployment ${JSON.stringify([inherited.__targetGroupName, inherited.__deployment?.name]).toLowerCase()}`);
  const parameters = { ...inherited, [generatedKey]: made };
  const declarations = Object.entries(template?.parameters ?? {}).map(([name, own]) => [name, parameterDeclaration(template, own) ?? own]);
  for (const [name, definition] of declarations) {
    if (definition.defaultValue !== undefined) parameters[name] = definition.defaultValue;
    // A nullable parameter with no value and no default is null.
    else if (definition.nullable === true && !Object.hasOwn(parameters, name)) parameters[name] = null;
  }
  deploymentParameters = suppliedParameters(template, deploymentParameters);
  for (const [name, definition] of Object.entries(deploymentParameters)) {
    if (definition?.value !== undefined) parameters[name] = definition.value;
  }
  for (const [name, definition] of declarations) {
    if (deploymentParameters[name]?.value === undefined && definition.defaultValue !== undefined) {
      parameters[name] = evaluateArmValue(definition.defaultValue, { ...parameters, __deferResourceReferences: false,
        [defaultKey]: { made: made && mapIn(made, `parameter ${name}`), calls: 0 } });
    }
    checkValue(parameters[name]);
  }
  return parameters;
}

// The value of deployment() for an inline template, in the documented shape. A languageVersion 2.0 template sees
// only the template's contentVersion and metadata. Location is present only outside resource group scope.
export function deploymentFunctionValue({ name, template, parameters = {}, mode = 'Incremental', location, resourceGroupScoped = true }) {
  const scoped = resourceGroupScoped || location === undefined ? {} : { location };
  if (String(template?.languageVersion ?? '').startsWith('2.')) {
    return { name, ...scoped, properties: { template: { contentVersion: template.contentVersion, metadata: template.metadata ?? {} } } };
  }
  copied(template); copied(parameters);
  // Not cloned here: deployment() gives each caller a copy, and a large template would be held twice.
  // Azure's template hash algorithm is not published; this is a stable decimal digest of the template.
  const templateHash = BigInt.asUintN(64, BigInt(`0x${createHash('sha256').update(JSON.stringify(template ?? {})).digest('hex').slice(0, 16)}`)).toString();
  return { name, ...scoped, properties: { template: template ?? {}, templateHash, parameters: parameters ?? {}, mode, provisioningState: 'Accepted' } };
}

export function deploymentResourceId(subscriptionId, resourceGroupName, name) {
  return resourceGroupName
    ? `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}/providers/Microsoft.Resources/deployments/${name}`
    : `/subscriptions/${subscriptionId}/providers/Microsoft.Resources/deployments/${name}`;
}

export function resourceCopy(copy) {
  return Array.isArray(copy) && copy.length === 1 ? copy[0] : copy;
}

// A property loop sets only its named index: copyIndex() without a loop name keeps the resource iteration.
export function copyContexts(copy, context, kind = 'output') {
  const fail = message => { const error = new Error(message); error.code = 'InvalidTemplate'; error.status = 400; throw error; };
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)) fail('A copy loop requires an object.');
  if (kind !== 'output' && (typeof copy.name !== 'string' || !copy.name)) fail('A resource copy loop requires a name.');
  if (kind === 'resource' && copy.mode === 'serial') {
    if (copy.batchSize !== undefined && (!Number.isInteger(copy.batchSize) || copy.batchSize < 1)) fail('Copy batchSize must be a positive integer.');
  } else if (copy.mode !== undefined && copy.mode !== 'parallel') {
    const error = new Error('Unsupported copy mode for this loop.');
    error.code = 'GlobalStackCopyNotImplemented'; error.status = 501; throw error;
  }
  const count = startValue(evaluateArmValue(copy.count, context), 'copy count');
  if (!Number.isInteger(count) || count < 0 || count > 800) fail('Copy count must be an integer between 0 and 800.');
  step(count * (4 + Object.keys(context).length / 4));
  return Array.from({ length: count }, (_, index) => ({ ...context, ...(kind === 'property' ? {} : { __copyIndex: index }),
    __copyIndices: { ...context.__copyIndices, ...(copy.name ? { [copy.name]: index } : {}) } }));
}

function evaluateLoop(loop, iterations) {
  const add = assembling(1, 1);
  return iterations.map(iteration => add(evaluateArmValue(loop.input, iteration)));
}

function outputType(template, name, output) {
  if (output.type !== undefined || output.$ref === undefined) return output.type ?? 'string';
  const type = parameterDeclaration(template, output)?.type;
  if (!type) throw templateError(`The type '${output.$ref}' of output '${name}' is not defined in the template.`);
  return type;
}

export function templateOutputs(template, context) {
  return Object.fromEntries(Object.entries(template.outputs ?? {}).map(([name, output]) => [
    name,
    {
      type: outputType(template, name, output),
      value: output.copy === undefined ? evaluateArmValue(output.value, context)
        : evaluateLoop(output.copy, copyContexts(output.copy, context)),
    },
  ]));
}

// User-defined template functions ("functions": [{ namespace, members }]), keyed by lower-case namespace.member.
export function templateFunctions(template) {
  const functions = {};
  for (const group of Array.isArray(template?.functions) ? template.functions : []) {
    for (const [name, member] of Object.entries(group?.members ?? {})) functions[`${String(group.namespace).toLowerCase()}.${name.toLowerCase()}`] = member;
  }
  return functions;
}

function callTemplateFunction(member, args, parameters) {
  const declared = member.parameters ?? [];
  if (args.length !== declared.length) { const error = new Error('The user-defined function was called with the wrong number of arguments.'); error.code = 'InvalidTemplate'; throw error; }
  // A user-defined function sees only its own parameters and the deployment scope, never template parameters or variables.
  step(12 + Object.keys(parameters).length / 2);
  const scope = scopeOf(parameters);
  scope.__deferResourceReferences = false;
  declared.forEach((item, i) => { scope[item.name] = evaluateArmArgument(args[i], parameters); });
  return evaluateArmValue(member.output?.value, scope);
}

export function addTemplateVariables(template, context) {
  context.__functions = templateFunctions(template);
  context.__languageVersion = template.languageVersion;
  const variables = {};
  // A nested template evaluated in the outer scope reads the variables of the template that contains it.
  step(Object.keys(context.__variables ?? {}).length / 2);
  if (context.__variables) Object.defineProperties(variables, Object.getOwnPropertyDescriptors(context.__variables));
  const variableContext = { ...context, __variables: variables, __variableScope: true };
  // ARM resolves variables on demand, so a variable or a variable copy loop may use one declared after it.
  const pending = new Set();
  const define = (name, compute) => Object.defineProperty(variables, name, { enumerable: true, configurable: true, get() {
    if (pending.has(name)) { const error = new Error(`The template variable '${name}' has a circular definition.`); error.code = 'InvalidTemplate'; error.status = 400; throw error; }
    pending.add(name);
    try {
      const value = checkValue(compute());
      Object.defineProperty(variables, name, { value, enumerable: true, writable: true, configurable: true });
      return value;
    } finally { pending.delete(name); }
  } });
  for (const [name, value] of Object.entries(template?.variables ?? {})) {
    if (name === 'copy' && isCopyLoopList(value)) for (const loop of value) define(loop.name, () => expandCopyLoops([loop], variableContext, false)[loop.name]);
    else define(name, () => evaluateArmValue(value, variableContext));
  }
  for (const name of Object.keys(variables)) void variables[name];
  context.__variables = variables;
  return context;
}

function armResourcePath(resourceType, names) {
  // A trailing slash on the type adds no type segment; Microsoft's dependsOn documentation uses that form.
  const [namespace, ...types] = withoutTrailing(String(resourceType), '/').split('/');
  if (!namespace || !types.length || names.length !== types.length) {
    throw new Error('ARM resource ID requires one name for each resource type segment.');
  }
  return `${namespace}/${types.map((type, index) => `${type}/${names[index]}`).join('/')}`;
}

function validationExpressionValue(value, parameters) {
  if (value === undefined && parameters.__strictValidation) {
    const error = new Error('This ARM reference could not be resolved during local template validation.');
    error.code = 'GLOBALSTACK_VALIDATION_EXPRESSION';
    throw error;
  }
  return value;
}

// Azure resolves reference() and list*() after the resource exists, so template
// validation can only carry the value. Array and object constructors may hold
// it; any other function that computes with it gives another such value.
class DeferredArmReference {}
export const deferredArmReference = Object.freeze(new DeferredArmReference());

export function isDeferredArmReference(value) {
  return value instanceof DeferredArmReference;
}

/** The Azure CLI sends the template as a JSON string; Azure accepts both forms. */
export function withInlineTemplate(body) {
  if (typeof body?.properties?.template !== 'string') return body;
  checkJsonShape(body.properties.template);
  try { return { ...body, properties: { ...body.properties, template: JSON.parse(body.properties.template) } }; }
  catch { return body; }
}

const deferredReferenceMessage = 'A reference() value cannot be computed during local template validation.';

function deferredReferenceError() {
  const error = new Error(deferredReferenceMessage);
  error.code = 'GLOBALSTACK_VALIDATION_EXPRESSION';
  return error;
}

// reference() and list*() accept the name of a resource declared in the same template, or in a languageVersion 2.0
// template its symbolic name. Evaluation and implicit dependencies both find the matching IDs here.
function templateResourceIds(name, parameters) {
  const key = String(name).toLowerCase(), symbolic = parameters.__symbolicResources?.[key];
  return symbolic ? [symbolic] : parameters.__templateResources?.[key] ?? [];
}

function symbolicResourceId(value, parameters) {
  if (typeof value !== 'string') return value;
  // subscriptionResourceId() gives a resource group this other ID.
  if (value.startsWith('/')) return value.replace(/^(\/subscriptions\/[^/]+)\/providers\/Microsoft\.Resources(\/resourceGroups\/[^/]+)$/i, '$1$2');
  const ids = templateResourceIds(value, parameters);
  if (ids.length > 1) throw templateError(`The resource name '${value}' is ambiguous in this template; reference it by resource ID.`);
  return ids[0] ?? value;
}

// The first argument of each reference() or list*() call in the expressions of a deferred value, where it is a name.
function referencedResourceNames(value, context) {
  if (Array.isArray(value)) return value.flatMap(item => referencedResourceNames(item, context));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => [...(isBracketed(key) ? referencedResourceNames(key, context) : []), ...referencedResourceNames(item, context)]);
  if (!hasDeferredExpression(value)) return [];
  step(value.length / 4);
  const text = canonicalArmFunctionNames(value.trim().slice(1, -1)), names = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") { quoted = !quoted; continue; }
    const call = quoted || /[A-Za-z0-9_.]/.test(text[i - 1] ?? '') ? null : /^(?:reference|list[A-Za-z0-9]*)\(/.exec(text.slice(i, i + 64));
    if (!call) continue;
    let depth = 0, inner = false, end = i + call[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === "'") inner = !inner;
      else if (!inner && text[end] === '(') depth++;
      else if (!inner && text[end] === ')' && --depth === 0) break;
    }
    step(1 + Math.floor((end - i) / 16));
    const [target] = splitArmArgs(text.slice(i + call[0].length, end));
    try {
      const name = target === undefined ? undefined : evaluateArmArgument(target, { ...context, __deferResourceReferences: false, __resourceLookup: undefined });
      if (typeof name === 'string' && !name.startsWith('/')) names.push(name);
    } catch { /* an argument that needs deployment-time state names no resource of this template */ }
  }
  return names;
}

function referencedDeploymentOutputs(targetId, parameters) {
  const targetName = targetId.split('/').at(-1);
  if (parameters.__undone?.has(targetId.toLowerCase())) throw templateError(`The deployment '${targetName}' did not succeed, so it has no outputs.`);
  step(Math.floor(Object.keys(parameters.__deploymentOutputs ?? {}).length / 8));
  if (targetId.startsWith('/')) return parameters.__deploymentOutputs?.[targetId.toLowerCase()];
  return parameters.__deploymentOutputs?.[targetId] ??
    parameters.__deploymentOutputs?.[targetName] ??
    Object.entries(parameters.__deploymentOutputs ?? {})
      .find(([key]) => key.toLowerCase().endsWith(`/${String(targetName).toLowerCase()}`))?.[1];
}

// A nested output was evaluated in the deferred first pass; finish it in the nested deployment's scope.
function finishDeploymentOutput(value, outputs, parameters) {
  return typeof parameters.__resourceLookup === 'function' && outputs.__evaluationContext
    ? finishArmValue(value, outputs.__evaluationContext, { __resourceLookup: parameters.__resourceLookup, __listAction: parameters.__listAction }) : value;
}

// These failures depend on an evaluated value. In a deployment output they
// occur after resource writes, while the same errors in inputs reject the PUT.
function evaluationError(message) {
  return Object.assign(templateError(message), { evaluationFailed: true });
}

// No expression has the value undefined: one that ends up without a value fails the template instead of
// being written out as the text 'undefined'.
function definedArmValue(result, text) {
  if (result === undefined) throw templateError(`The template language expression '${String(text).slice(0, 200)}' has no value.`);
  return result;
}

function evaluateArmArgument(value, context, allowDeferred = false) {
  const text = value.trim();
  step();
  if (/^-?\d+$/.test(text)) return Number(text);
  const result = text.startsWith("'") ? unquoteArm(text) : evaluateArmExpression(text, context);
  if (!allowDeferred && isDeferredArmReference(result)) throw deferredReferenceError();
  if (typeof result === 'string' || Array.isArray(result)) step(result.length / 1024);
  return definedArmValue(result, text);
}

// Encoding a host name that is not ASCII takes the engine the square of its length.
function uriHostLength(text) {
  const host = /^[\x00-\x20]*(?:[a-z][a-z0-9+.-]*:[/\\]*|[/\\]{2,})([^/\\?#]*)/i.exec(text.replace(/[\t\n\r]/g, ''))?.[1] ?? '';
  return /[^\x00-\x7f]|%/.test(host) ? host.length : 0;
}

// ARM guid() uses this UUIDv5 namespace and joins its string arguments with a hyphen.
const armGuidNamespace = Buffer.from('11fb06fb712d4ddd98c7e71bbd588830', 'hex');
export function armGuid(args) {
  const bytes = createHash('sha1').update(armGuidNamespace).update(args.join('-'), 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Splits `fn(...)` followed by accessors (`[expr]` or `.name`) at the top level, respecting quoted strings.
// Returns null when the text is a plain call with no accessors.
export function splitArmAccessChain(text) {
  const head = /^[A-Za-z_][A-Za-z0-9_.]*\(/.exec(text);
  if (!head) return null;
  let i = head[0].length, depth = 1, quoted = false;
  const scanBalanced = (open, close) => {
    for (; i < text.length; i++) {
      const char = text[i];
      if (quoted) { if (char === "'") { if (text[i + 1] === "'") i++; else quoted = false; } continue; }
      if (char === "'") quoted = true;
      else if (char === '(' || char === '[') depth++;
      else if (char === ')' || char === ']') { depth--; if (depth === 0) { if (char !== close) return false; i++; return true; } }
    }
    return false;
  };
  if (!scanBalanced('(', ')')) return null;
  const base = text.slice(0, i), accessors = [];
  while (i < text.length) {
    if (text[i] === '[') {
      const start = ++i; depth = 1;
      if (!scanBalanced('[', ']')) return null;
      accessors.push({ index: text.slice(start, i - 1) });
    } else if (text[i] === '.') {
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
      if (!name) return null;
      accessors.push({ property: name[0] }); i += 1 + name[0].length;
    } else return null;
  }
  return accessors.length ? { base, accessors } : null;
}

// Top-level properties of Azure's environment() result.
const azureEnvironmentKeys = new Set(['name', 'gallery', 'graph', 'portal', 'graphAudience', 'activeDirectoryDataLake', 'batch', 'media',
  'sqlManagement', 'vmImageAliasDoc', 'resourceManager', 'authentication', 'suffixes']);

// Property names are case-insensitive.
function propertyKey(value, key) {
  if (!value || typeof value !== 'object' || ['__proto__', 'constructor', 'prototype'].includes(key)) return undefined;
  return keysOf(value).find(name => name.toLowerCase() === key.toLowerCase());
}

function applyArmAccessors(value, accessors, parameters) {
  for (const accessor of accessors) {
    const key = accessor.property ?? evaluateArmArgument(accessor.index, parameters);
    if (Array.isArray(value) && Number.isInteger(key)) {
      if (key < 0 || key >= value.length) throw evaluationError('ARM array index is out of bounds.');
      value = value[key];
      continue;
    }
    const found = !Array.isArray(value) && typeof key === 'string' ? propertyKey(value, key) : undefined;
    if (found === undefined) { const error = new Error(`The template value has no property '${key}'.`); error.code = 'InvalidTemplate'; error.status = 400; throw error; }
    value = value[found];
  }
  return value;
}

// reference() and list*() read a resource after it is deployed, so a first pass keeps them as text. listKeys,
// listCredentials and listConnectionStrings are excluded because their results derive from the resource ID.
// Inside variables reference() is refused, and a list*() call is evaluated with the variable.
const deferredResourceFunction = /\b(?:reference|list(?!Keys\(|Credentials\(|ConnectionStrings\()[A-Za-z0-9]*)\(/i;
const isDeferredText = (text, parameters) => (parameters.__variableScope ? /(?<![\w.])reference\(/i : deferredResourceFunction).test(text.replace(/'[^']*'/g, "''"));

// ARM function names are case-insensitive; the evaluator matches the documented spelling, so calls are
// rewritten to it first. Member names of user-defined functions (after '.') and quoted text are left alone.
const armFunctionNames = ['add', 'and', 'array', 'base64', 'base64ToJson', 'base64ToString', 'bool', 'coalesce', 'concat', 'contains',
  'copyIndex', 'createArray', 'createObject', 'dataUri', 'dataUriToString', 'dateTimeAdd', 'dateTimeFromEpoch', 'dateTimeToEpoch',
  'deployer', 'deployment', 'div', 'empty', 'endsWith', 'environment', 'equals', 'extensionResourceId', 'false', 'filter', 'first',
  'flatten', 'float', 'format', 'greater', 'greaterOrEquals', 'groupBy', 'guid', 'if', 'indexOf', 'int', 'intersection', 'items', 'join',
  'json', 'lambda', 'lambdaVariables', 'last', 'lastIndexOf', 'length', 'less', 'lessOrEquals', 'listAccountSas', 'listCallbackUrl',
  'listConnectionStrings', 'listCredentials', 'listKeys', 'listSecrets', 'listServiceSas', 'managementGroup', 'managementGroupResourceId',
  'map', 'mapValues', 'max', 'min', 'mod', 'mul', 'newGuid', 'not', 'null', 'objectKeys', 'or', 'padLeft', 'parameters', 'pickZones',
  'range', 'reduce', 'reference', 'references', 'replace', 'resourceGroup', 'resourceId', 'shallowMerge', 'skip', 'sort', 'split',
  'startsWith', 'string', 'sub', 'subscription', 'subscriptionResourceId', 'substring', 'take', 'tenant', 'tenantResourceId', 'toLower',
  'toObject', 'toUpper', 'trim', 'tryGet', 'union', 'uniqueString', 'uri', 'uriComponent', 'uriComponentToString', 'utcNow', 'variables'];
const armFunctionSpelling = new Map(armFunctionNames.map(name => [name.toLowerCase(), name]));
export function canonicalArmFunctionNames(text) {
  let output = '', done = 0;
  const wordAt = /[A-Za-z_][A-Za-z0-9_]*/y;
  for (let i = 0; i < text.length;) {
    if (text[i] === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) break;
      i = end + 1; continue;
    }
    wordAt.lastIndex = i;
    const name = /[A-Za-z0-9_.]/.test(text[i - 1] ?? '') ? undefined : wordAt.exec(text)?.[0];
    if (!name) { i += 1; continue; }
    let next = i + name.length;
    while (/\s/.test(text[next] ?? '')) next += 1;
    const spelling = text[next] === '(' ? armFunctionSpelling.get(name.toLowerCase()) : undefined;
    if (spelling !== undefined && spelling !== name) { output += text.slice(done, i) + spelling; done = i + name.length; }
    i += name.length;
  }
  return output + text.slice(done);
}

// Parameter and variable names are case-insensitive in ARM.
function caseInsensitiveKey(container, name) {
  if (!container || typeof name !== 'string') return undefined;
  if (Object.hasOwn(container, name)) return name;
  return keysOf(container).find(candidate => candidate.toLowerCase() === name.toLowerCase() && !candidate.startsWith('__'));
}
// A name the template does not declare is a template error, never an undefined value.
function templateMember(container, name, kind, help) {
  const key = caseInsensitiveKey(container, name);
  if (key === undefined) throw evaluationError(`The template ${kind} '${name}' is not found. Please see ${help} for usage details.`);
  return container[key];
}

// Expressions nest by recursion; a bound keeps a hostile template from exhausting the stack.
const maximumExpressionDepth = 256;
let expressionDepth = 0;
export function evaluateArmExpression(expression, parameters) {
  if (!hasTemplateMeter()) return withTemplateMeter(() => evaluateArmExpression(expression, parameters));
  if (expression.length > expressionLimit()) exceed(`The language expression length limit exceeded. Limit: '${expressionLimit()}' and actual: '${expression.length}'.`);
  if (expressionDepth >= maximumExpressionDepth) exceed(`The template language expression is nested more than ${maximumExpressionDepth} levels deep.`);
  step(6 + expression.length / 8);
  expressionDepth += 1;
  try { return nesting(() => evaluateArmExpressionText(expression, parameters)); }
  finally { expressionDepth -= 1; }
}

function evaluateArmExpressionText(expression, parameters) {
  const text = canonicalArmFunctionNames(expression.trim());
  if (parameters.__deferResourceReferences && isDeferredText(text, parameters)) {
    if (parameters.__variableScope) throw templateError('A template variable cannot use reference(), because variables are evaluated before the resources exist.');
    // A resourceGroup() next to a reference() is refused before anything is written.
    if (parameters.__deployment && !parameters.__resourceGroupName) checkDeclaredNames(text, parameters);
    // Retain the loop index when references are resolved after resource creation.
    return `[${text.replace(/'[^']*'|\bcopyIndex\(([^()]*)\)/g, part => part[0] === "'" ? part : String(evaluateArmExpression(part, { ...parameters, __deferResourceReferences: false })))}]`;
  }
  if (/^-?\d+$/.test(text)) return Number(text);
  // Chained access on any expression result, such as variables('x')[copyIndex()].name. Property paths on
  // reference() keep their dedicated handling below.
  const chain = splitArmAccessChain(text);
  if (chain && !(/^reference\(/.test(chain.base) && chain.accessors.every(item => item.property))) {
    let base;
    try { base = evaluateArmExpression(chain.base, parameters); }
    catch (error) {
      // Built-ins served only with a property path (resourceGroup().location and similar) keep their forms below.
      if (!['GlobalStackTemplateExpressionNotImplemented', 'GLOBALSTACK_VALIDATION_EXPRESSION'].includes(error.code) || !chain.accessors.every(item => item.property)) throw error;
    }
    if (base !== undefined) {
      if (isDeferredArmReference(base)) throw deferredReferenceError();
      try { return applyArmAccessors(base, chain.accessors, parameters); }
      catch (error) {
        // environment() is modelled only in part: a real Azure property it lacks is an emulator gap; any other
        // property is a template error, as on Azure.
        if (chain.base !== 'environment()' || !azureEnvironmentKeys.has(chain.accessors[0]?.property)) {
          if (chain.base !== 'environment()') throw error;
          const invalid = new Error(`The template language expression '${text.slice(0, 200)}' is not valid: the property does not exist.`);
          invalid.code = 'InvalidTemplate'; invalid.status = 400; throw invalid;
        }
        const gap = new Error(`This ARM expression is not implemented by the local deployment runtime: [${text.slice(0, 200)}]`);
        gap.code = 'GlobalStackTemplateExpressionNotImplemented'; gap.status = 501; throw gap;
      }
    }
  }
  if (text === 'environment()') {
    return { name: 'AzureCloud', authentication: { loginEndpoint: 'https://login.microsoftonline.com/', audiences: ['https://management.core.windows.net/', 'https://management.azure.com/'] },
      resourceManager: 'https://management.azure.com/', suffixes: { sqlServerHostname: '.database.windows.net', storage: 'core.windows.net', keyvaultDns: '.vault.azure.net' } };
  }
  if (text === 'true()') return true;
  if (text === 'false()') return false;
  if (text === 'null()') return null;
  const equalsMatch = text.match(/^equals\((.*)\)$/s);
  if (equalsMatch) {
    const args = splitArmArgs(equalsMatch[1]);
    if (args.length !== 2) { const error = new Error('ARM equals requires two arguments.'); error.code = 'InvalidTemplate'; throw error; }
    return evaluateArmArgument(args[0], parameters) === evaluateArmArgument(args[1], parameters);
  }
  const ifMatch = text.match(/^if\((.*)\)$/s);
  if (ifMatch) {
    const args = splitArmArgs(ifMatch[1]);
    if (args.length !== 3) { const error = new Error('ARM if requires three arguments.'); error.code = 'InvalidTemplate'; throw error; }
    const condition = evaluateArmArgument(args[0], parameters);
    if (typeof condition !== 'boolean') { const error = new Error('ARM if condition must be boolean.'); error.code = 'InvalidTemplate'; throw error; }
    return evaluateArmArgument(args[condition ? 1 : 2], parameters);
  }
  // Without the first test a long text that does not end in ']' costs the square of its length.
  const indexMatch = text.endsWith(']') && text.match(/^(.*\))\[(.*)\]$/s);
  if (indexMatch) {
    const array = evaluateArmExpression(indexMatch[1], parameters);
    if (isDeferredArmReference(array)) throw deferredReferenceError();
    const index = evaluateArmArgument(indexMatch[2], parameters);
    if (!Array.isArray(array) || !Number.isInteger(index) || index < 0 || index >= array.length) {
      throw evaluationError('ARM array index is out of bounds or is not an integer.');
    }
    return array[index];
  }
  const objectMatch = text.match(/^createObject\((.*)\)$/s);
  if (objectMatch) {
    const args = splitArmArgs(objectMatch[1]).map((arg, index) => evaluateArmArgument(arg, parameters, index % 2 === 1));
    if (args.length % 2 || args.some((arg, index) => index % 2 === 0 && typeof arg !== 'string')) {
      const error = new Error('ARM createObject requires string keys paired with values.'); error.code = 'InvalidTemplate'; error.status = 400; throw error;
    }
    args.forEach(arg => copied(arg));
    return checkValue(Object.fromEntries(Array.from({ length: args.length / 2 }, (_, index) => [args[index * 2], args[index * 2 + 1]])));
  }
  const arrayMatch = text.match(/^createArray\((.*)\)$/s);
  if (arrayMatch) {
    const add = assembling(1, 1);
    return splitArmArgs(arrayMatch[1]).map(arg => add(evaluateArmArgument(arg, parameters, true)));
  }
  // The public Azure cloud, which is the cloud GlobalStack emulates.
  if (text === 'environment()') {
    return { name: 'AzureCloud', gallery: 'https://gallery.azure.com/', graph: 'https://graph.windows.net/', portal: 'https://portal.azure.com',
      resourceManager: 'https://management.azure.com/', activeDirectoryDataLake: 'https://datalake.azure.net/',
      authentication: { loginEndpoint: 'https://login.microsoftonline.com/', audiences: ['https://management.core.windows.net/', 'https://management.azure.com/'], tenant: 'common', identityProvider: 'AAD' },
      suffixes: { acrLoginServer: '.azurecr.io', azureDatalakeAnalyticsCatalogAndJob: 'azuredatalakeanalytics.net', azureDatalakeStoreFileSystem: 'azuredatalakestore.net',
        azureFrontDoorEndpointSuffix: 'azurefd.net', keyvaultDns: '.vault.azure.net', sqlServerHostname: '.database.windows.net', storage: 'core.windows.net' } };
  }
  const logicMatch = text.match(/^(not|and|or)\((.*)\)$/s);
  if (logicMatch) {
    const args = splitArmArgs(logicMatch[2]).map(arg => evaluateArmArgument(arg, parameters));
    if (!args.every(value => typeof value === 'boolean') || (logicMatch[1] === 'not' ? args.length !== 1 : args.length < 2)) {
      const error = new Error(`ARM ${logicMatch[1]} requires boolean arguments.`); error.code = 'InvalidTemplate'; throw error;
    }
    return logicMatch[1] === 'not' ? !args[0] : logicMatch[1] === 'and' ? args.every(Boolean) : args.some(Boolean);
  }
  const sliceMatch = text.match(/^(take|skip)\((.*)\)$/s);
  if (sliceMatch) {
    const args = splitArmArgs(sliceMatch[2]);
    if (args.length !== 2) { const error = new Error(`ARM ${sliceMatch[1]} requires two arguments.`); error.code = 'InvalidTemplate'; throw error; }
    const value = evaluateArmArgument(args[0], parameters), count = evaluateArmArgument(args[1], parameters);
    if ((!Array.isArray(value) && typeof value !== 'string') || !Number.isInteger(count)) {
      const error = new Error(`ARM ${sliceMatch[1]} requires an array or string and an integer.`); error.code = 'InvalidTemplate'; throw error;
    }
    const bounded = Math.max(0, Math.min(count, value.length));
    return produced(sliceMatch[1] === 'take' ? value.slice(0, bounded) : value.slice(bounded));
  }
  const lengthMatch = text.match(/^length\((.*)\)$/s);
  if (lengthMatch) {
    const value = evaluateArmArgument(lengthMatch[1], parameters, true);
    if (isDeferredArmReference(value)) throw deferredReferenceError();
    if (!Array.isArray(value) && typeof value !== 'string') throw new Error('ARM length requires an array or string.');
    return value.length;
  }
  const copyMatch = text.match(/^copyIndex\((.*)\)$/s);
  if (copyMatch) {
    const args = splitArmArgs(copyMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    const named = typeof args[0] === 'string';
    const index = named ? parameters.__copyIndices?.[args[0]] : parameters.__copyIndex;
    const offset = args[named ? 1 : 0] ?? 0;
    if (args.length > (named ? 2 : 1) || !Number.isInteger(index) || !Number.isInteger(offset)) {
      const error = new Error('copyIndex requires an active loop and an integer offset.'); error.code = 'InvalidTemplate'; throw error;
    }
    return index + offset;
  }
  const parameterMatch = text.match(/^parameters\('([^']+)'\)$/);
  if (parameterMatch) return validationExpressionValue(templateMember(parameters, parameterMatch[1], 'parameter', 'https://aka.ms/arm-syntax-parameters'), parameters);

  const variableMatch = text.match(/^variables\('([^']+)'\)$/);
  if (variableMatch) return validationExpressionValue(templateMember(parameters.__variables, variableMatch[1], 'variable', 'https://aka.ms/arm-syntax-variables'), parameters);

  if (text === 'subscription().subscriptionId') return parameters.__subscriptionId;
  if (text === 'subscription().tenantId') return localIdentity.tenantId;
  // ARM template cloud metadata is separate from the local CLI transport
  // metadata endpoint. This runtime currently targets Azure public cloud.
  if (text === 'environment().authentication.loginEndpoint') return 'https://login.microsoftonline.com/';

  const uriMatch = text.match(/^uri\((.*)\)$/s);
  if (uriMatch) {
    const args = splitArmArgs(uriMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length !== 2 || args.some(arg => typeof arg !== 'string')) {
      const error = new Error('ARM uri requires two string arguments.'); error.code = 'InvalidTemplate'; error.status = 400; throw error;
    }
    // How much percent-encoding adds is known only afterwards; it is at most three times the arguments.
    args.forEach(arg => { copied(arg); step(arg.length / 16 + uriHostLength(arg) ** 2 / 256); });
    let href;
    try { href = new URL(args[1], args[0]).href; }
    catch { const error = new Error('ARM uri requires a valid absolute base URI.'); error.code = 'InvalidTemplate'; error.status = 400; throw error; }
    return produced(href);
  }

  const formatMatch = text.match(/^format\((.*)\)$/s);
  if (formatMatch) {
    const [formatString, ...args] = splitArmArgs(formatMatch[1]);
    const template = evaluateArmArgument(formatString, parameters);
    if (typeof template !== 'string') throw templateError('ARM format requires a string format.');
    return compositeFormat(template, args.map(arg => evaluateArmArgument(arg, parameters)));
  }

  const invalid = message => { const error = new Error(message); error.code = 'InvalidTemplate'; error.status = 400; return error; };
  // Semantics below follow a captured Azure deployment: replace is case-sensitive, string() of a float
  // fails, string() of objects is compact JSON, contains() on objects ignores key case, on strings it does not.
  const replaceMatch = text.match(/^replace\((.*)\)$/s);
  if (replaceMatch) {
    const args = splitArmArgs(replaceMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length !== 3 || !args.every(arg => typeof arg === 'string')) throw invalid('ARM replace requires three string arguments.');
    return produced(textReplace(...args));
  }
  const stringMatch = text.match(/^string\((.*)\)$/s);
  if (stringMatch) {
    const args = splitArmArgs(stringMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length !== 1) throw invalid('ARM string requires one argument.');
    const [value] = args;
    if (typeof value === 'number' && !Number.isInteger(value)) throw invalid("The template language function 'string' does not accept a Float.");
    if (typeof value === 'string' || value === null || typeof value !== 'object') return String(value);
    checkValue(value);
    return produced(JSON.stringify(value));
  }
  const jsonMatch = text.match(/^json\((.*)\)$/s);
  if (jsonMatch) {
    const args = splitArmArgs(jsonMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length !== 1 || typeof args[0] !== 'string') throw invalid('ARM json requires one string argument.');
    step(args[0].length / 4);
    let parsed;
    try { parsed = parseBoundedJson(args[0]); } catch (error) { if (error instanceof JsonShapeError) exceed(error.message); throw invalid('ARM json received invalid JSON.'); }
    return produced(parsed);
  }
  const containsMatch = text.match(/^contains\((.*)\)$/s);
  if (containsMatch) {
    const args = splitArmArgs(containsMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length !== 2) throw invalid('ARM contains requires two arguments.');
    const [container, item] = args;
    examined(item);
    if (typeof container === 'string') return textIndexOf(container, String(item)) >= 0;
    if (Array.isArray(container)) return indexOfArm(container, item) >= 0;
    if (container && typeof container === 'object') {
      const wanted = String(item).toLowerCase();
      return keysOf(container).some(key => key.toLowerCase() === wanted);
    }
    throw invalid('ARM contains requires a string, array or object.');
  }
  const emptyMatch = text.match(/^empty\((.*)\)$/s);
  if (emptyMatch) {
    const args = splitArmArgs(emptyMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length !== 1) throw invalid('ARM empty requires one argument.');
    const [value] = args;
    if (value === null || value === undefined) return true;
    if (typeof value === 'string' || Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return keysOf(value).length === 0;
    throw invalid('ARM empty requires a string, array or object.');
  }
  const guidMatch = text.match(/^guid\((.*)\)$/s);
  if (guidMatch) {
    const args = splitArmArgs(guidMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (!args.length || !args.every(arg => typeof arg === 'string')) throw invalid('ARM guid requires string arguments.');
    args.forEach(arg => copied(arg));
    return armGuid(args);
  }

  // String and collection functions: toLower/toUpper, split, first/last, union (objects merge shallowly, later wins;
  // arrays keep first occurrences), not.
  const simpleMatch = text.match(/^(toLower|toUpper|split|first|last|union|not)\((.*)\)$/s);
  if (simpleMatch) {
    const args = splitArmArgs(simpleMatch[2]).map(arg => evaluateArmArgument(arg, parameters));
    const [name, value] = [simpleMatch[1], args[0]];
    if (name === 'toLower' || name === 'toUpper') {
      if (args.length !== 1 || typeof value !== 'string') throw invalid(`ARM ${name} requires one string argument.`);
      // A changed case has at most three times the characters.
      step(value.length / 32);
      return produced(name === 'toLower' ? value.toLowerCase() : value.toUpperCase());
    }
    if (name === 'not') { if (args.length !== 1 || typeof value !== 'boolean') throw invalid('ARM not requires one boolean argument.'); return !value; }
    if (name === 'split') {
      if (args.length !== 2 || typeof value !== 'string' || !(typeof args[1] === 'string' || Array.isArray(args[1]))) throw invalid('ARM split requires a string and a delimiter.');
      return splitArm(value, [args[1]].flat());
    }
    if (name === 'first' || name === 'last') {
      if (args.length !== 1 || !(typeof value === 'string' || Array.isArray(value))) throw invalid(`ARM ${name} requires a string or array.`);
      return value.length ? (name === 'first' ? value[0] : value[value.length - 1]) : (typeof value === 'string' ? '' : null);
    }
    if (!args.length) throw invalid('ARM union requires arguments.');
    if (args.every(Array.isArray)) {
      args.forEach(arg => copied(arg));
      const seen = new Set();
      step(args.reduce((count, list) => count + list.length, 0));
      return checkValue(args.flat(1).filter(item => { const key = JSON.stringify(item); return !seen.has(key) && seen.add(key); }));
    }
    if (args.every(arg => arg && typeof arg === 'object' && !Array.isArray(arg))) { args.forEach(arg => step(keysOf(copied(arg)).length)); return checkValue(Object.assign({}, ...args)); }
    throw invalid('ARM union requires arrays only or objects only.');
  }

  const concatMatch = text.match(/^concat\((.*)\)$/s);
  if (concatMatch) {
    const args = splitArmArgs(concatMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    if (args.length && args.every(Array.isArray)) { args.forEach(arg => copied(arg)); return checkValue(args.flat(1)); }
    // Microsoft's variable-iteration example concatenates a string with copyIndex(), so integers join as decimal text.
    if (args.length && args.every(arg => typeof arg === 'string' || Number.isInteger(arg)) && args.some(arg => typeof arg === 'string')) {
      const length = args.reduce((total, arg) => total + String(arg).length, 0);
      makingText(length); step(length / 128);
      return produced(args.join(''));
    }
    const error = new Error('ARM concat requires arrays only or strings only.'); error.code = 'InvalidTemplate'; error.status = 400; throw error;
  }

  const resourceIdMatch = text.match(/^(subscriptionResourceId|resourceId)\((.*)\)$/s);
  if (resourceIdMatch) {
    const args = splitArmArgs(resourceIdMatch[2]).map(arg => evaluateArmArgument(arg, parameters));
    args.forEach(arg => copied(arg));
    // A type starts 'namespace.name/'; a pattern would cost the square of the length of a long name.
    const typeIndex = args.findIndex(arg => { const dot = String(arg).indexOf('.', 1); return typeof arg === 'string' && dot > 0 && !arg.startsWith('/') && arg.indexOf('/', 1) > dot + 1; });
    if (typeIndex < 0 || typeIndex > 2) throw new Error('Unsupported ARM resource ID arguments.');
    const path = armResourcePath(args[typeIndex], args.slice(typeIndex + 1));
    if (resourceIdMatch[1] === 'subscriptionResourceId') {
      if (typeIndex > 1) throw new Error('subscriptionResourceId accepts at most one subscription argument.');
      const subscriptionId = typeIndex === 1 ? args[0] : parameters.__subscriptionId;
      if (!subscriptionId) throw new Error('ARM resource ID requires a subscription context.');
      return produced(`/subscriptions/${subscriptionId}/providers/${path}`);
    }
    const subscriptionId = typeIndex === 2 ? args[0] : parameters.__subscriptionId;
    const resourceGroupName = typeIndex > 0 ? args[typeIndex - 1] : parameters.__resourceGroupName;
    if (!subscriptionId) throw new Error('ARM resource ID requires a subscription context.');
    return produced(`/subscriptions/${subscriptionId}${resourceGroupName ? `/resourceGroups/${resourceGroupName}` : ''}/providers/${path}`);
  }

  const extensionResourceIdMatch = text.match(/^extensionResourceId\((.*)\)$/s);
  if (extensionResourceIdMatch) {
    const args = splitArmArgs(extensionResourceIdMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    args.forEach(arg => copied(arg));
    const [base, type, ...names] = args;
    return produced(`${String(base).replace(/\/$/, '')}/providers/${armResourcePath(type, names)}`);
  }

  const readMatch = parameters.__validationReferences && text.match(/^(?:reference|list[A-Za-z0-9]*)\((.*)\)(?:\.[A-Za-z_][A-Za-z0-9_.]*)?$/s);
  if (readMatch) {
    splitArmArgs(readMatch[1]).forEach(arg => evaluateArmArgument(arg, parameters));
    return deferredArmReference;
  }

  const referenceOutputMatch = text.match(/^reference\((.*)\)\.outputs\.([^.\]]+)\.value((?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/s);
  if (referenceOutputMatch) {
    const [target] = splitArmArgs(referenceOutputMatch[1]);
    const outputs = referencedDeploymentOutputs(String(symbolicResourceId(evaluateArmArgument(target, parameters), parameters)), parameters);
    const value = outputs?.[referenceOutputMatch[2]]?.value;
    const path = referenceOutputMatch[3].split('.').slice(1).map(property => ({ property }));
    if (value !== undefined) return applyArmAccessors(finishDeploymentOutput(value, outputs, parameters), path, parameters);
    // While resources are written, a missing output is read or refused below. Its text must not become a value.
    if (typeof parameters.__resourceLookup !== 'function') return validationExpressionValue(value, parameters) ?? `[${text}]`;
  }

  const referenceMatch = text.match(/^reference\((.*)\)(?:\.([A-Za-z_][A-Za-z0-9_.]*))?$/s);
  if (referenceMatch && typeof parameters.__resourceLookup === 'function') {
    const [target, , mode] = splitArmArgs(referenceMatch[1]).map(arg => evaluateArmArgument(arg, parameters));
    const id = symbolicResourceId(target, parameters);
    parameters[guardKey]?.(id, 'read');
    const outputs = /\/providers\/Microsoft\.Resources\/deployments\/[^/]+$/i.test(String(id)) ? referencedDeploymentOutputs(id, parameters) : null;
    const resource = outputs ? { id, name: id.split('/').at(-1), type: 'Microsoft.Resources/deployments',
      properties: { provisioningState: 'Succeeded', outputs: finishDeploymentOutput({ ...outputs }, outputs, parameters) } } : parameters.__resourceLookup(id);
    if (!resource) {
      const error = new Error(`The referenced resource '${id}' was not found.`);
      error.code = 'ResourceNotFound'; error.status = 404; throw error;
    }
    if (mode !== undefined && String(mode).toLowerCase() !== 'full') throw new Error('Unsupported ARM reference mode.');
    let value = mode === undefined ? resource.properties : withoutBillingFeatures(resource);
    const preview = parameters[previewTemplateKey];
    let readable;
    if (preview) {
      const { globalstack, templateJson, ...visible } = readableResource(withoutBillingFeatures(resource));
      if (resource.type === 'Microsoft.Insights/components') {
        const withoutCredentials = object => Object.fromEntries(Object.entries(object ?? {})
          .filter(([key]) => !/^(instrumentationKey|connectionString)$/i.test(key)));
        readable = mode === undefined ? withoutCredentials(visible.properties)
          : { ...withoutCredentials(visible), properties: withoutCredentials(visible.properties) };
      } else readable = mode === undefined ? visible.properties : visible;
    }
    for (const key of referenceMatch[2]?.split('.') ?? []) {
      const found = propertyKey(value, key);
      if (found === undefined) {
        const error = new Error(`The referenced resource has no property '${key}'.`);
        error.code = 'InvalidTemplate'; error.status = 400; throw error;
      }
      if (preview) readable = readable?.[found];
      value = value[found];
    }
    if (preview && !isDeepStrictEqual(value, readable)) {
      throw Object.assign(new Error('Use only readable configuration fields in resource references for what-if.'), { code: 'GlobalStackWhatIfNotImplemented' });
    }
    return value;
  }

  // listKeys(id, apiVersion): the result of the provider's listKeys route where one exists, otherwise deterministic
  // per-resource keys so templates that wire a key deploy locally. The keys authorize nothing outside this emulator.
  const listKeysMatch = text.match(/^listKeys\((.*)\)$/s);
  if (listKeysMatch) {
    const id = symbolicResourceId(splitArmArgs(listKeysMatch[1]).map(arg => evaluateArmArgument(arg, parameters))[0], parameters);
    parameters[guardKey]?.(id, 'listKeys');
    const result = listKeysResultForResourceId(id);
    // Workspace templates could use the fallback aliases before shared keys were available.
    if (result && !result.primarySharedKey) return result;
    const key = slot => keyHash().update(`globalstack-listkeys:${String(id).toLowerCase()}:${slot}`).digest('base64').slice(0, 44);
    return { ...result, primaryKey: key(1), secondaryKey: key(2), key1: key(1), key2: key(2) };
  }

  // listCredentials and listConnectionStrings return what the matching POST route returns. An account that is not
  // stored yet takes its kind from the template that declares it.
  const listActionMatch = text.match(/^(listCredentials|listConnectionStrings)\((.*)\)$/is);
  if (listActionMatch) {
    const id = symbolicResourceId(splitArmArgs(listActionMatch[2]).map(arg => evaluateArmArgument(arg, parameters))[0], parameters);
    parameters[guardKey]?.(id, listActionMatch[1]);
    const stored = typeof parameters.__resourceLookup === 'function' && typeof id === 'string' ? parameters.__resourceLookup(id) : null;
    if (stored?.type === 'Microsoft.ContainerRegistry/registries' && stored.properties?.adminUserEnabled !== true) {
      throw invalid(`Cannot perform credential operations for ${stored.id} as admin user is disabled.`);
    }
    const kind = stored?.kind ?? parameters.__cosmosAccountKinds?.[String(id).split('/').at(-1).toLowerCase()];
    const result = listActionResultForResourceId(id, listActionMatch[1], { kind });
    if (result) return result;
    throw invalid(`The resource '${String(id).slice(0, 200)}' does not support the ${listActionMatch[1]} action.`);
  }

  // Any other list*(resource, apiVersion, functionValues) returns what the emulated POST action returns.
  const genericListMatch = text.match(/^(list[A-Za-z0-9]*)\((.*)\)$/s);
  if (genericListMatch && typeof parameters.__listAction === 'function') {
    const [target, apiVersion, functionValues] = splitArmArgs(genericListMatch[2]).map(arg => evaluateArmArgument(arg, parameters));
    const id = symbolicResourceId(target, parameters);
    parameters[guardKey]?.(id, genericListMatch[1]);
    const result = parameters.__listAction(id, genericListMatch[1], apiVersion, functionValues);
    if (result !== null && result !== undefined) return copied(result);
  }

  // Property access on a function result, such as variables('roles').reader. Specific forms above win.
  const memberMatch = text.match(/^(.*[)\]])\.([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/s);
  if (memberMatch && !/^reference\(/.test(memberMatch[1])) {
    let value = evaluateArmExpression(memberMatch[1], parameters);
    for (const key of memberMatch[2].split('.')) {
      const found = propertyKey(value, key);
      if (found === undefined) throw invalid(`The template value has no property '${key}'.`);
      value = value[found];
    }
    return value;
  }

  const userFunction = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/s.exec(text);
  const member = userFunction && parameters.__functions?.[`${userFunction[1].toLowerCase()}.${userFunction[2].toLowerCase()}`];
  if (member) return callTemplateFunction(member, userFunction[3].trim() ? splitArmArgs(userFunction[3]) : [], parameters);

  const general = text.match(/^([A-Za-z][A-Za-z0-9]*)\((.*)\)$/s);
  if (general && Object.hasOwn(armGeneralFunctions, general[1].toLowerCase())) {
    return armGeneralFunctions[general[1].toLowerCase()](general[2].trim() ? splitArmArgs(general[2]) : [], parameters);
  }

  if (parameters.__strictValidation) {
    const error = new Error('This ARM expression is not supported by local template validation.');
    error.code = 'GLOBALSTACK_VALIDATION_EXPRESSION';
    throw error;
  }
  const error = new Error(`This ARM expression is not implemented by the local deployment runtime: [${text.length > 200 ? `${text.slice(0, 200)}...` : text}]`);
  error.code = 'GlobalStackTemplateExpressionNotImplemented'; error.status = 501; throw error;
}

const notImplemented = message => { const error = new Error(message); error.code = 'GlobalStackTemplateExpressionNotImplemented'; error.status = 501; return error; };

// format() follows .NET composite formatting: {index[,alignment][:formatString]}, with {{ and }} as literal braces.
// Numeric format strings N, D and X are supported; other format strings are reported as not implemented.
// Making one takes a hundred times as long as using it.
const groupedFormats = new Map();
function groupedFormat(digits) {
  if (!groupedFormats.has(digits)) groupedFormats.set(digits, new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  return groupedFormats.get(digits);
}
function formatArmNumber(value, spec) {
  if (!spec) return String(value);
  const match = /^([NnDdXx])(\d{0,2})$/.exec(spec);
  if (!match || typeof value !== 'number') throw notImplemented(`The format string '${spec}' is not implemented by the local deployment runtime.`);
  const kind = match[1].toUpperCase(), precision = match[2] === '' ? null : Number(match[2]);
  if (kind === 'N') return groupedFormat(precision ?? 2).format(value);
  if (!Number.isInteger(value)) throw templateError(`The format string '${spec}' requires an integer.`);
  if (kind === 'D') return `${value < 0 ? '-' : ''}${String(Math.abs(value)).padStart(precision ?? 0, '0')}`;
  const hex = (value < 0 ? BigInt.asUintN(64, BigInt(value)) : BigInt(value)).toString(16).padStart(precision ?? 0, '0');
  return match[1] === 'X' ? hex.toUpperCase() : hex;
}
function compositeFormat(template, values) {
  let output = '';
  step(1 + template.length / 8);
  for (let i = 0; i < template.length; i++) {
    const char = template[i];
    if (char === '}') {
      if (template[i + 1] !== '}') throw templateError('ARM format string has an unmatched closing brace.');
      output += '}'; i++; continue;
    }
    if (char !== '{') { output += char; continue; }
    if (template[i + 1] === '{') { output += '{'; i++; continue; }
    const end = template.indexOf('}', i);
    const item = end < 0 ? null : /^\s*(\d+)\s*(?:,\s*(-?\d+)\s*)?(?::(.*))?$/s.exec(template.slice(i + 1, end));
    if (!item) throw templateError('ARM format string has an invalid format item.');
    const index = Number(item[1]);
    if (index >= values.length) throw templateError('ARM format string references an argument that was not provided.');
    const value = values[index];
    if (item[3]) step(4);
    examined(value);
    let text = typeof value === 'number' ? formatArmNumber(value, item[3]) : String(value);
    const width = item[2] === undefined ? 0 : Number(item[2]);
    makingText(output.length + Math.max(text.length, Math.abs(width)));
    text = width < 0 ? text.padEnd(-width) : text.padStart(width);
    output += text; i = end;
  }
  return produced(output);
}

// utcNow() formats with .NET date and time format strings: a single character is a standard format, anything
// longer is a custom format. The value is UTC with the invariant culture.
const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const standardDateFormats = { d: 'MM/dd/yyyy', D: 'dddd, dd MMMM yyyy', g: 'MM/dd/yyyy HH:mm', G: 'MM/dd/yyyy HH:mm:ss', o: "yyyy'-'MM'-'dd'T'HH':'mm':'ss'.'fffffff'Z'",
  O: "yyyy'-'MM'-'dd'T'HH':'mm':'ss'.'fffffff'Z'", r: "ddd, dd MMM yyyy HH':'mm':'ss 'GMT'", R: "ddd, dd MMM yyyy HH':'mm':'ss 'GMT'",
  s: "yyyy'-'MM'-'dd'T'HH':'mm':'ss", t: 'HH:mm', T: 'HH:mm:ss', u: "yyyy'-'MM'-'dd HH':'mm':'ss'Z'", f: 'dddd, dd MMMM yyyy HH:mm',
  F: 'dddd, dd MMMM yyyy HH:mm:ss', U: 'dddd, dd MMMM yyyy HH:mm:ss', m: 'MMMM dd', M: 'MMMM dd', y: 'yyyy MMMM', Y: 'yyyy MMMM' };
export function formatArmDateTime(date, format = "yyyyMMdd'T'HHmmss'Z'") {
  let pattern = format;
  if (pattern.length === 1) {
    pattern = standardDateFormats[pattern];
    if (!pattern) throw templateError(`The date and time format '${format}' is not a valid standard format.`);
  }
  const pad = (value, width) => String(value).padStart(width, '0');
  const hours = date.getUTCHours();
  const tokens = { yyyy: () => pad(date.getUTCFullYear(), 4), yy: () => pad(date.getUTCFullYear() % 100, 2), MMMM: () => monthNames[date.getUTCMonth()],
    MMM: () => monthNames[date.getUTCMonth()].slice(0, 3), MM: () => pad(date.getUTCMonth() + 1, 2), M: () => String(date.getUTCMonth() + 1),
    dddd: () => dayNames[date.getUTCDay()], ddd: () => dayNames[date.getUTCDay()].slice(0, 3), dd: () => pad(date.getUTCDate(), 2), d: () => String(date.getUTCDate()),
    HH: () => pad(hours, 2), H: () => String(hours), hh: () => pad(hours % 12 || 12, 2), h: () => String(hours % 12 || 12),
    mm: () => pad(date.getUTCMinutes(), 2), m: () => String(date.getUTCMinutes()), ss: () => pad(date.getUTCSeconds(), 2), s: () => String(date.getUTCSeconds()),
    tt: () => (hours < 12 ? 'AM' : 'PM'), t: () => (hours < 12 ? 'A' : 'P') };
  step(pattern.length);
  let output = '';
  for (let i = 0; i < pattern.length;) {
    const char = pattern[i];
    if (char === "'" || char === '"') {
      const end = pattern.indexOf(char, i + 1);
      if (end < 0) throw templateError('The date and time format has an unterminated quoted string.');
      output += pattern.slice(i + 1, end); i = end + 1; continue;
    }
    if (char === '\\') { output += pattern[i + 1] ?? ''; i += 2; continue; }
    if (char === '%') { i++; continue; }
    if (char === 'f' || char === 'F') {
      let count = 0; while (pattern[i + count] === char) count++;
      if (count > 7) throw templateError('The date and time format has too many fraction digits.');
      const digits = pad(date.getUTCMilliseconds(), 3).padEnd(7, '0').slice(0, count);
      output += char === 'F' ? digits.replace(/0+$/, '') : digits; i += count; continue;
    }
    const token = /[yMdHhmst]/.test(char) && ['yyyy', 'MMMM', 'dddd', 'MMM', 'ddd', 'yy', 'MM', 'dd', 'HH', 'hh', 'mm', 'ss', 'tt', 'M', 'd', 'H', 'h', 'm', 's', 't']
      .find(candidate => pattern.startsWith(candidate, i));
    if (token) { output += tokens[token](); i += token.length; continue; }
    if (/[gKz]/.test(char) || char === 'y') throw notImplemented(`The date and time format specifier '${char}' is not implemented by the local deployment runtime.`);
    output += char; i++;
  }
  return produced(output);
}
const parameterDefaultOnly = name => templateError(`The template function '${name}' is only valid in the default value of a parameter.`);

// Template functions beyond the core set: strings, numbers, comparisons, collections, lambdas and scope objects.
// ARM string comparisons in indexOf, startsWith and endsWith are case-insensitive.
const templateError = message => { const error = new Error(message); error.code = 'InvalidTemplate'; error.status = 400; return error; };
function lambdaOf(text, parameters, arity) {
  const match = text.trim().match(/^lambda\((.*)\)$/s);
  const parts = match ? splitArmArgs(match[1]) : [];
  if (parts.length !== arity + 1) throw templateError(`ARM lambda requires ${arity} variable name(s) and an expression.`);
  const names = parts.slice(0, arity).map(part => unquoteArm(part.trim()));
  const body = parts.at(-1), scopeSteps = 2 + Object.keys(parameters).length / 4;
  return (...values) => step(scopeSteps) ?? evaluateArmArgument(body, { ...parameters, __lambda: { ...(parameters.__lambda ?? {}), ...Object.fromEntries(names.map((name, i) => [name, values[i]])) } }, true);
}
function armArgs(raw, parameters, min, max = min) {
  if (raw.length < min || raw.length > max) throw templateError(`ARM function requires ${min === max ? min : `${min} to ${max}`} argument(s).`);
  return raw.map(arg => evaluateArmArgument(arg, parameters));
}
// The position of the first item with the same JSON, or -1.
function indexOfArm(list, item, last = false) {
  examined(list); examined(item);
  step(list.length);
  const wanted = JSON.stringify(item), same = value => JSON.stringify(value) === wanted;
  return last ? list.findLastIndex(same) : list.findIndex(same);
}
// Both texts in lower case, for the comparisons that ignore it.
function foldedTexts(values) {
  step((strings(values).reduce((length, value) => length + value.length, 0) / 16));
  return values.map(value => value.toLowerCase());
}
const searchArm = (text, needle, last) => textIndexOf(...foldedTexts([text, needle]), last);
function splitArm(text, delimiters) {
  let parts = [text];
  for (const delimiter of delimiters) {
    const next = [];
    for (const part of parts) for (const piece of textSplit(part, String(delimiter))) next.push(piece);
    // Another delimiter can still shorten the list, so only the last one is the result.
    parts = copied(next);
  }
  return checkValue(parts);
}
const numbers = values => { if (!values.every(Number.isInteger)) throw templateError('ARM numeric functions require integer arguments.'); return values; };
const strings = values => { if (!values.every(value => typeof value === 'string')) throw templateError('ARM string functions require string arguments.'); return values; };
const extreme = (values, pick) => { step(values.length / 16); return numbers(values).reduce((a, b) => pick(a, b), pick()); };
const compare = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string') return a - b; step((a.length + b.length) / 16); return a.localeCompare(b); };
const armGeneralFunctions = {
  join: (raw, p) => { const [list, delimiter] = armArgs(raw, p, 2); if (!Array.isArray(list) || typeof delimiter !== 'string') throw templateError('ARM join requires an array and a string delimiter.');
    let length = 0; step(list.length / 2);
    const parts = list.map((item, i) => { const text = String(item); length += text.length + (i ? delimiter.length : 0); makingText(length); return text; });
    return produced(parts.join(delimiter)); },
  startswith: (raw, p) => { const [a, b] = foldedTexts(armArgs(raw, p, 2)); return a.startsWith(b); },
  endswith: (raw, p) => { const [a, b] = foldedTexts(armArgs(raw, p, 2)); return a.endsWith(b); },
  indexof: (raw, p) => { const [a, b] = armArgs(raw, p, 2); return Array.isArray(a) ? indexOfArm(a, b) : searchArm(a, b); },
  lastindexof: (raw, p) => { const [a, b] = armArgs(raw, p, 2); return Array.isArray(a) ? indexOfArm(a, b, true) : searchArm(a, b, true); },
  substring: (raw, p) => { const [value, start, length] = armArgs(raw, p, 2, 3); strings([value]); numbers(length === undefined ? [start] : [start, length]);
    if (start < 0 || start > value.length || (length !== undefined && (length < 0 || start + length > value.length))) throw evaluationError('ARM substring index or length is out of range.');
    return produced(length === undefined ? value.slice(start) : value.slice(start, start + length)); },
  trim: (raw, p) => { const [value] = strings(armArgs(raw, p, 1)); step(value.length / 256); return produced(value.trim()); },
  padleft: (raw, p) => { const [value, width, pad = ' '] = armArgs(raw, p, 2, 3); numbers([width]); examined(value); const text = String(value), fill = String(pad)[0] ?? ' ';
    makingText(Math.max(text.length, width)); step(Math.max(0, width) / 64); return produced(text.padStart(width, fill)); },
  base64: (raw, p) => { const [value] = strings(armArgs(raw, p, 1)); makingText(4 * Math.ceil(Buffer.byteLength(value) / 3)); step(value.length / 64); return produced(Buffer.from(value, 'utf8').toString('base64')); },
  // Four characters make at most three bytes, and a byte that is not UTF-8 becomes a character of three.
  base64tostring: (raw, p) => { const [value] = strings(armArgs(raw, p, 1)); step(value.length / 64); return produced(Buffer.from(value, 'base64').toString('utf8')); },
  // Deterministic 13-character lowercase base32 value; Azure's hash is not published, so values differ from Azure.
  uniquestring: (raw, p) => { const values = armArgs(raw, p, 1, 64); values.forEach(value => copied(value)); step(12); const digest = createHash('sha256').update(values.map(String).join('-')).digest();
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'; let bits = 0n; for (const byte of digest.subarray(0, 9)) bits = (bits << 8n) | BigInt(byte);
    return Array.from({ length: 13 }, (_, i) => alphabet[Number((bits >> BigInt(67 - 5 * (i + 1))) & 31n)]).join(''); },
  int: (raw, p) => { const [value] = armArgs(raw, p, 1); if (typeof value === 'string') step(value.length / 64); const number = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value; numbers([number]); return number; },
  bool: (raw, p) => { const [value] = armArgs(raw, p, 1); if (typeof value === 'boolean') return value; if (value === 1 || value === 0) return value === 1;
    if (typeof value === 'string') step(value.length / 32);
    if (typeof value === 'string' && ['true', 'false'].includes(value.toLowerCase())) return value.toLowerCase() === 'true'; throw templateError('ARM bool requires a boolean, 0, 1, true or false.'); },
  add: (raw, p) => { const [a, b] = numbers(armArgs(raw, p, 2)); return a + b; },
  sub: (raw, p) => { const [a, b] = numbers(armArgs(raw, p, 2)); return a - b; },
  mul: (raw, p) => { const [a, b] = numbers(armArgs(raw, p, 2)); return a * b; },
  div: (raw, p) => { const [a, b] = numbers(armArgs(raw, p, 2)); if (b === 0) throw evaluationError('ARM div by zero.'); return Math.trunc(a / b); },
  mod: (raw, p) => { const [a, b] = numbers(armArgs(raw, p, 2)); if (b === 0) throw evaluationError('ARM mod by zero.'); return a % b; },
  min: (raw, p) => { const values = armArgs(raw, p, 1, 64); return extreme(values.length === 1 && Array.isArray(values[0]) ? values[0] : values, Math.min); },
  max: (raw, p) => { const values = armArgs(raw, p, 1, 64); return extreme(values.length === 1 && Array.isArray(values[0]) ? values[0] : values, Math.max); },
  range: (raw, p) => { const [start, count] = numbers(armArgs(raw, p, 2)); if (count < 0 || count > 10000) throw templateError('ARM range count must be between 0 and 10000.'); step(count / 8); return produced(Array.from({ length: count }, (_, i) => start + i)); },
  greater: (raw, p) => { const [a, b] = armArgs(raw, p, 2); return compare(a, b) > 0; },
  greaterorequals: (raw, p) => { const [a, b] = armArgs(raw, p, 2); return compare(a, b) >= 0; },
  less: (raw, p) => { const [a, b] = armArgs(raw, p, 2); return compare(a, b) < 0; },
  lessorequals: (raw, p) => { const [a, b] = armArgs(raw, p, 2); return compare(a, b) <= 0; },
  coalesce: (raw, p) => { for (const arg of raw) { const value = evaluateArmArgument(arg, p); if (value !== null && value !== undefined) return value; } return null; },
  array: (raw, p) => { const [value] = armArgs(raw, p, 1); return Array.isArray(value) ? value : produced([value]); },
  items: (raw, p) => { const [value] = armArgs(raw, p, 1); if (!value || typeof value !== 'object' || Array.isArray(value)) throw templateError('ARM items requires an object.');
    const keys = keysOf(value); step(keys.length * Math.log2(keys.length + 1)); producingItems(value, keys.length);
    return keys.sort((a, b) => a.localeCompare(b)).map(key => ({ key, value: value[key] })); },
  intersection: (raw, p) => { const values = armArgs(raw, p, 2, 64); for (const value of values) step(Object.keys(produced(value) ?? {}).length * 2);
    if (values.every(Array.isArray)) { const sets = values.slice(1).map(list => new Set(list.map(item => JSON.stringify(item)))); return values[0].filter(item => { const key = JSON.stringify(item); return sets.every(set => set.has(key)); }); }
    if (values.every(value => value && typeof value === 'object' && !Array.isArray(value))) return Object.fromEntries(Object.entries(values[0]).filter(([key, item]) => values.every(other => JSON.stringify(other[key]) === JSON.stringify(item))));
    throw templateError('ARM intersection requires all arrays or all objects.'); },
  lambdavariables: (raw, p) => { const [name] = armArgs(raw, p, 1); if (!p.__lambda || !Object.hasOwn(p.__lambda, name)) throw templateError(`ARM lambda variable '${name}' is not defined.`); return p.__lambda[name]; },
  map: (raw, p) => { if (raw.length !== 2) throw templateError('ARM map requires an array and a lambda.'); const list = evaluateArmArgument(raw[0], p); const fn = lambdaOf(raw[1], p, 1); if (!Array.isArray(list)) throw templateError('ARM map requires an array.'); const add = assembling(1, 1); return list.map(item => add(fn(item))); },
  filter: (raw, p) => { if (raw.length !== 2) throw templateError('ARM filter requires an array and a lambda.'); const list = evaluateArmArgument(raw[0], p); const fn = lambdaOf(raw[1], p, 1); if (!Array.isArray(list)) throw templateError('ARM filter requires an array.'); return produced(list.filter(item => fn(item) === true)); },
  reduce: (raw, p) => { if (raw.length !== 3) throw templateError('ARM reduce requires an array, an initial value and a lambda.'); const list = evaluateArmArgument(raw[0], p); const fn = lambdaOf(raw[2], p, 2); if (!Array.isArray(list)) throw templateError('ARM reduce requires an array.'); return list.reduce((current, next) => fn(current, next), evaluateArmArgument(raw[1], p)); },
  sort: (raw, p) => { if (raw.length !== 2) throw templateError('ARM sort requires an array and a lambda.'); const list = evaluateArmArgument(raw[0], p); const fn = lambdaOf(raw[1], p, 2); if (!Array.isArray(list)) throw templateError('ARM sort requires an array.'); return [...produced(list)].sort((a, b) => fn(a, b) === true ? -1 : fn(b, a) === true ? 1 : 0); },
  toobject: (raw, p) => { if (raw.length < 2 || raw.length > 3) throw templateError('ARM toObject requires an array, a key lambda and an optional value lambda.'); const list = evaluateArmArgument(raw[0], p); const key = lambdaOf(raw[1], p, 1); const value = raw[2] ? lambdaOf(raw[2], p, 1) : item => item;
    if (!Array.isArray(list)) throw templateError('ARM toObject requires an array.'); return checkValue(Object.fromEntries(list.map(item => [copied(String(examined(key(item)))), copied(value(item))]))); },
  resourcegroup: (raw, p) => { armArgs(raw, p, 0);
    if (p.__deployment && !p.__resourceGroupName) throw templateError("resourceGroup() has no value in a deployment to a subscription. In a nested template that deploys to a resource group, set the scope in expressionEvaluationOptions to 'inner', or use subscription().");
    const id = `/subscriptions/${p.__subscriptionId}/resourceGroups/${p.__resourceGroupName}`;
    return { id, name: p.__resourceGroupName, type: 'Microsoft.Resources/resourceGroups', location: p.__resourceGroupLocation, properties: { provisioningState: 'Succeeded' } }; },
  subscription: (raw, p) => { armArgs(raw, p, 0); return { id: `/subscriptions/${p.__subscriptionId}`, subscriptionId: p.__subscriptionId, tenantId: localIdentity.tenantId, displayName: 'GlobalStack local subscription' }; },
  deployer: (raw, p) => { armArgs(raw, p, 0); const { objectId, tenantId } = p[deployerKey] ?? localIdentity; return { objectId, tenantId }; },
  tenant: (raw, p) => { armArgs(raw, p, 0); return { tenantId: localIdentity.tenantId, countryCode: 'US', displayName: 'GlobalStack local tenant' }; },
  deployment: (raw, p) => { armArgs(raw, p, 0); if (!p.__deployment) throw notImplemented('deployment() is not available in this evaluation scope.'); return cloned(p.__deployment); },
  utcnow: (raw, p) => { const [format] = strings(armArgs(raw, p, 0, 1)); if (!p[defaultKey]) throw parameterDefaultOnly('utcNow'); return generated(p, format === undefined ? ['utcNow'] : ['utcNow', format], () => formatArmDateTime(new Date(), format)); },
  newguid: (raw, p) => { armArgs(raw, p, 0); if (!p[defaultKey]) throw parameterDefaultOnly('newGuid'); return generated(p, ['newGuid'], randomUUID); },
};

// Only a string with both brackets is an expression, or an escaped literal when it starts with '[['.
const isBracketed = text => text.startsWith('[') && text.endsWith(']');

function escapeArmLiterals(value) {
  if (typeof value === 'string') return isBracketed(value.trim()) ? value.replace(/^(\s*)\[/, '$1[[') : value;
  if (Array.isArray(value)) return value.map(escapeArmLiterals);
  if (value && typeof value === 'object' && !isDeferredArmReference(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [isBracketed(key) ? `[${key}` : key, escapeArmLiterals(item)]));
  return value;
}

// Property and variable iteration: "copy": [{ "name", "count", "input" }] produces one array per named loop.
// The deployment expands resource copies separately.
function isCopyLoopList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(loop => loop && typeof loop === 'object' && !Array.isArray(loop)
    && typeof loop.name === 'string' && loop.name && Object.hasOwn(loop, 'count') && Object.hasOwn(loop, 'input'));
}
// The deferred first pass escapes literals, so a remaining '[...]' string is an expression kept for the second pass.
export function hasDeferredExpression(value) {
  if (typeof value === 'string') return isBracketed(value.trim()) && !value.trim().startsWith('[[');
  return Boolean(value) && typeof value === 'object' && Object.entries(value).some(([key, item]) => (isBracketed(key) && hasDeferredExpression(key)) || hasDeferredExpression(item));
}
function expandCopyLoops(loops, parameters, propertyLoop = true) {
  return Object.fromEntries(loops.map(loop => [loop.name, evaluateLoop(loop, copyContexts(loop, parameters, propertyLoop ? 'property' : 'variable'))]));
}

export function evaluateArmValue(value, parameters, expandCopies = true, originalKeys) {
  if (!hasTemplateMeter()) return withTemplateMeter(() => evaluateArmValue(value, parameters, expandCopies, originalKeys));
  step();
  return value !== null && typeof value === 'object' ? nesting(() => evaluateArmContainer(value, parameters, expandCopies, originalKeys)) : evaluateArmText(value, parameters);
}

// Finishes the result of a deferred first pass. That pass expanded every copy loop of the template, so a 'copy' left is data.
export function finishArmValue(value, context, readers, originalKeys) {
  return evaluateArmValue(value, { ...context, ...readers, __deferResourceReferences: false }, false, originalKeys);
}

function evaluateArmContainer(value, parameters, expandCopies, originalKeys) {
  if (Array.isArray(value)) return value.map(item => evaluateArmValue(item, parameters, expandCopies));
  step(2 * keysOf(value).length);
  if (expandCopies && isCopyLoopList(value.copy)) {
    const { copy, ...rest } = value;
    return { ...evaluateArmValue(rest, parameters), ...expandCopyLoops(copy, parameters) };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    let evaluatedKey = isBracketed(key) ? evaluateArmValue(key, parameters) : key;
    if (isDeferredArmReference(evaluatedKey)) evaluatedKey = key;
    if (typeof evaluatedKey !== 'string') {
      const error = new Error('An ARM object property name must evaluate to a string.');
      error.code = 'InvalidTemplate'; error.status = 400; throw error;
    }
    originalKeys?.set(evaluatedKey, key);
    return [evaluatedKey, evaluateArmValue(item, parameters, expandCopies)];
  }));
}

// The evaluation stops at the first reference(). A name after it that the template does not declare is an error all the same,
// and so is resourceGroup() without a resource group.
function checkDeclaredNames(expression, parameters) {
  const text = expression.trim(), { base = text, accessors = [] } = splitArmAccessChain(text) ?? {};
  const [, name, list = ''] = /^([A-Za-z0-9_.]+)\((.*)\)$/s.exec(base) ?? [], args = splitArmArgs(list);
  if (/^resourceGroup$/i.test(name) || /^(?:parameters|variables)$/i.test(name) && args[0]?.startsWith("'")) evaluateArmExpression(base, parameters);
  // A branch that is not chosen can name anything.
  if (/^if$/i.test(name)) args.splice(1);
  for (const part of [...args, ...accessors.flatMap(({ index }) => index ?? [])]) checkDeclaredNames(part, parameters);
}

function evaluateArmText(value, parameters) {
  if (typeof value !== 'string') return value;
  step(value.length / 256);
  const trimmed = value.trim();
  // ARM escapes a literal string that starts with '[' as '[['; it is never evaluated.
  // A variable is read as a value and not evaluated again, so it does not keep the escape.
  const deferring = parameters.__deferResourceReferences && !parameters.__variableScope;
  if (!isBracketed(trimmed)) return value;
  if (trimmed.startsWith('[[')) return deferring ? value : value.replace(/^(\s*)\[\[/, '$1[');
  let result;
  try { result = definedArmValue(evaluateArmExpression(trimmed.slice(1, -1), parameters), trimmed); }
  catch (error) {
    if (error.message !== deferredReferenceMessage) throw error;
    checkDeclaredNames(trimmed.slice(1, -1), parameters);
    return deferredArmReference;
  }
  // A deferred first pass is evaluated again later, so literal results that start with '[' are escaped
  // to stop them being read as expressions. Expressions with reference() return a deferred placeholder instead.
  return deferring && !isDeferredText(trimmed, parameters) ? escapeArmLiterals(typeof result === 'string' ? checkValue(result) : produced(result)) : result;
}

/** The ID of what an operation writes or of the nested deployment that a link starts, or null without one. */
export function operationId({ kind, id, name, subscriptionId, providerRoute: route }) {
  if (kind === 'resourceGroup') return `/subscriptions/${subscriptionId}/resourceGroups/${name}`;
  if (kind === 'deployment' || kind === 'link') return id ?? null;
  return kind === 'resource' ? `${route.scopeId ?? `/subscriptions/${route.subscriptionId}${route.resourceGroupName ? `/resourceGroups/${route.resourceGroupName}` : ''}`}/providers/${route.providerNamespace}/${route.typePath}` : null;
}

/**
 * The resources that one template declares, under every name a dependsOn entry may use for them. An exact name goes
 * before a looser one, so that a child does not take the place of a resource that is called what its last segment is.
 */
function dependencyNames() {
  const symbolic = new Map(), exact = new Map(), loose = new Map();
  const normal = key => withoutTrailing(String(key).toLowerCase(), '/');
  let complete = true;
  const add = (map, keys, operation) => {
    for (const key of keys) {
      if (typeof key !== 'string' || !key) continue;
      const name = kept(normal(key));
      if (!map.has(name)) map.set(name, new Set());
      if (operation) map.get(name).add(operation);
    }
  };
  const find = key => {
    const name = normal(key);
    return symbolic.get(name) ?? exact.get(name) ?? loose.get(name);
  };
  return {
    /** `operation` is null for a resource that is not deployed: what depends on it has nothing to wait for. */
    declare(names, operation) {
      add(symbolic, names.symbolic ?? [], operation); add(exact, names.exact ?? [], operation); add(loose, names.loose ?? [], operation);
    },
    /** Some resources that are not deployed have names that cannot be listed (a copy of zero, children of a skipped resource). */
    incomplete() { complete = false; },
    /**
     * Sets `requires`, the operations that `operation` waits for, and `elsewhere`, the IDs it names that this template
     * does not write. Another nested deployment can write those, which sorting finds out.
     */
    resolve(operation) {
      const wait = (targets, id) => {
        for (const target of targets) operation.requires.add(target);
        if (id?.startsWith('/') && [...targets].every(({ existing }) => existing)) operation.elsewhere.push(normal(id));
      };
      for (const entry of operation.dependsOn ?? []) {
        const targets = find(entry);
        if (!targets && complete) throw templateError(`The resource '${entry}' is not defined in the template. Please see https://aka.ms/arm-syntax-resources for usage details.`);
        wait(targets ?? [], entry);
      }
      // reference() or list*() of a resource of this template by name (or symbolic name) is an implicit dependency; by ID it is not.
      const [value, context] = operation.reads ?? [];
      for (const name of referencedResourceNames(value, context)) for (const id of templateResourceIds(name, context)) wait(find(id) ?? [], id);
      // A name can also stand for the resource itself, next to the one that is meant.
      operation.requires.delete(operation.end ?? operation);
    },
  };
}

/** Every shorter path that a lower-case ID starts with. The IDs of its parent resources and its resource group are among them. */
function parentPaths(id) {
  return id.split('/').map((_, index, parts) => parts.slice(0, index).join('/')).filter(Boolean);
}

/**
 * Follows a list of operations in their order and tells which cannot run, because something they depend on failed or
 * did not run. `undone` has the lower-case IDs of what failed or did not run in the whole deployment. A nested deployment
 * that is expanded when it is reached has a list of its own, which does not show what it shares with the other lists.
 */
export function deploymentProgress(undone) {
  const succeeded = new Map();
  const orphan = operation => undone.size > 0 && [...parentPaths(operationId(operation)?.toLowerCase() ?? ''), ...operation.elsewhere ?? []].some(id => undone.has(id));
  return {
    blocked(operation) {
      const all = new Set([operation]);
      for (const each of all) {
        if (orphan(each)) return true;
        // A nested deployment that has ended keeps its outcome. Any other link is followed again, because `undone` changes.
        const isEnd = link => link.kind === 'link' && !link.end && !link.existing, ended = isEnd(each);
        for (const target of each.requires) {
          if (succeeded.get(target) === false) return true;
          if (target.kind === 'link' && !(succeeded.has(target) && (ended || isEnd(target)))) all.add(target);
          else if (!succeeded.has(target)) throw new Error(`The deployment step ${operationId(target)} has not run, but a step that depends on it was reached.`);
        }
      }
      return false;
    },
    finish(operation, success) {
      succeeded.set(operation, success);
      // A second nested deployment can write the same resource. The last write counts.
      if (success) undone.delete(operationId(operation).toLowerCase());
      else for (const id of [operationId(operation), ...operation.deployments ?? []]) undone.add(id.toLowerCase());
    },
  };
}

/**
 * A child waits for the last write of its parent, but that write can wait for the child. This follows the operations in
 * their order. Where that stops, a child that waits for nothing else takes the last write that is done instead. What is
 * left after that is circular. `repeated` has the children, each with all writes of a parent. Every edge is followed once.
 */
function releaseRepeatedWrites(operations, repeated) {
  const steps = new Map([...operations].map(operation => [operation, { operation, parents: [], waiting: [], pending: 0, held: 0 }]));
  const parents = new Map();
  for (const [operation, writes] of repeated) {
    if (!parents.has(writes)) {
      parents.set(writes, { last: steps.get(writes.at(-1)), children: [] });
      for (const [index, write] of writes.entries()) Object.assign(steps.get(write), { index, writeOf: parents.get(writes) });
    }
    const child = steps.get(operation), parent = parents.get(writes);
    // `held` counts what a child cannot do without: any one write of the parent, and all that it requires except the last write.
    child.parents.push(parent); child.held++; parent.children.push(child);
  }
  for (const step of steps.values()) {
    // A group does not wait for what it depends on here, because that can give way.
    if (step.operation.kind === 'resourceGroup') continue;
    for (const target of step.operation.requires ?? []) {
      const required = steps.get(target), optional = step.parents.some(({ last }) => last === required);
      required.waiting.push([step, optional]); step.pending++;
      if (!optional) step.held++;
    }
  }
  const ready = [...steps.values()].filter(({ pending }) => !pending), released = [];
  const release = step => { if (--step.held === 0) released.push(step); };
  for (let step; (step = ready.pop() ?? released.pop());) {
    if (step.done) continue;
    for (const { last, done } of step.parents) if (!last.done) { step.operation.requires.delete(last.operation); step.operation.requires.add(done.operation); }
    step.done = true;
    for (const [next, optional] of step.waiting) {
      if (--next.pending === 0) ready.push(next);
      if (!optional) release(next);
    }
    const parent = step.writeOf;
    if (parent && !parent.done) for (const child of parent.children) release(child);
    if (parent && !(parent.done?.index > step.index)) parent.done = step;
  }
}

/**
 * Orders operations by what they require. A link only passes a dependency on, so it is not part of the result. The start
 * of a nested deployment is, right after the last operation it waits for: a nested deployment without resources has no other step.
 */
function sortDeploymentOperations(operations) {
  const links = operations.filter(({ kind }) => kind === 'link');
  const sorted = operations.filter(({ kind }) => kind !== 'link').sort((left, right) => {
    if (left.kind === 'resourceGroup' && right.kind !== 'resourceGroup') return -1;
    if (right.kind === 'resourceGroup' && left.kind !== 'resourceGroup') return 1;
    if (left.kind !== 'resource' || right.kind !== 'resource') return 0;
    const leftSegments = left.providerRoute.typePath.split('/').length + (left.providerRoute.scopeId?.split('/').length ?? 0);
    const rightSegments = right.providerRoute.typePath.split('/').length + (right.providerRoute.scopeId?.split('/').length ?? 0);
    return leftSegments - rightSegments;
  });
  // A resource waits for its parent resources, also for one that another nested deployment writes.
  const ids = new Map([...sorted, ...links].map(operation => [operation, operationId(operation)?.toLowerCase() ?? '']));
  const written = Map.groupBy(sorted.filter(({ kind }) => kind === 'resource'), operation => ids.get(operation));
  const byId = new Map([...written].map(([id, writes]) => [id, writes.at(-1)])), repeated = [];
  for (const operation of sorted) {
    const parents = operation.kind === 'resource' ? parentPaths(ids.get(operation)) : [];
    for (const id of parents) if (byId.has(id) && !operation.requires.has(byId.get(id))) {
      operation.requires.add(byId.get(id));
      if (written.get(id).length > 1) repeated.push([operation, written.get(id)]);
    }
  }
  // An operation waits for what writes the IDs in `elsewhere`. Each larger list looks them up again, also for the links in it.
  const every = new Set(operations), within = new Map(), found = [];
  for (const each of every) for (const target of each.requires ?? []) every.add(target);
  for (const [operation, id] of ids) for (const deployment of [...operation.deployments ?? [], ...operation.kind === 'resource' ? [] : [id]]) within.set(deployment, [...within.get(deployment) ?? [], operation]);
  for (const operation of every) {
    for (const target of operation.found ?? []) operation.requires.delete(target);
    operation.found = [];
  }
  if (repeated.length) releaseRepeatedWrites(every, repeated);
  for (const operation of every) {
    for (const id of operation.elsewhere ?? []) for (const target of byId.has(id) ? [byId.get(id)] : within.get(id) ?? []) {
      if (target !== operation && !operation.requires.has(target)) found.push([operation, target]);
    }
  }
  const waitsFor = (operation, past = () => true) => {
    const all = new Set([operation]);
    for (const each of all) if (past(each)) for (const target of each.requires ?? []) all.add(target);
    return all;
  };
  const connect = (operation, target) => { operation.requires.add(target); operation.found.push(target); };
  const viaLink = pair => pair.some(({ kind }) => kind === 'link');
  // These never make a circle. What a group depends on gives way below, and a link, which has no step of its own, goes last.
  const connected = found.filter(pair => !viaLink(pair) && !waitsFor(pair[1], ({ kind }) => kind !== 'resourceGroup').has(pair[0]) && (connect(...pair), true));
  // It waits for its resource group too. A group does not wait for what goes into it, also when the template says so.
  const groups = sorted.filter(({ kind }) => kind === 'resourceGroup'), contents = new Map(groups.map(group => [ids.get(group), new Set()]));
  if (groups.length) for (const [operation, id] of ids) if (operation.kind !== 'resourceGroup') contents.get(id.split('/', 5).join('/'))?.add(operation);
  for (const operation of every) for (const id of operation.elsewhere ?? []) contents.get(id)?.add(operation);
  for (const group of groups) for (const operation of contents.get(ids.get(group))) operation.requires.add(group);
  for (const group of groups) {
    const inside = contents.get(ids.get(group)), circular = target => [...waitsFor(target)].some(operation => inside.has(operation));
    if (inside.size && circular(group)) for (const target of [...group.requires].filter(circular)) group.requires.delete(target);
  }
  if (groups.length) for (const [operation, target] of connected) if (waitsFor(target).has(operation)) operation.requires.delete(target);
  for (const pair of found) if (viaLink(pair) && !waitsFor(pair[1]).has(pair[0])) connect(...pair);
  const active = new Set(), complete = new Set();
  function visit(operation) {
    if (complete.has(operation)) return;
    if (active.has(operation)) throw new Error('Circular resource dependency in deployment template.');
    active.add(operation);
    for (const target of operation.requires ?? []) visit(target);
    // It is not known yet which groups a nested deployment that is expanded later goes into, so the groups come first where they can.
    if (operation.kind === 'deployment') {
      const found = new Map();
      const waitsForActive = each => {
        if (!found.has(each)) {
          found.set(each, active.has(each));
          if (!active.has(each) && !complete.has(each)) found.set(each, [...each.requires ?? []].some(waitsForActive));
        }
        return found.get(each);
      };
      for (const group of groups) if (!waitsForActive(group)) visit(group);
    }
    active.delete(operation); complete.add(operation);
  }
  try { for (const operation of [...sorted, ...links]) visit(operation); }
  catch (error) { return [{ kind: 'error', status: 400, code: 'InvalidTemplate', message: error.message }]; }
  const place = new Map();
  let last = 0;
  for (const operation of complete) place.set(operation, operation.kind === 'link' ? Math.max(0, ...[...operation.requires].map(target => place.get(target))) : ++last);
  return [...complete].filter(operation => operation.kind !== 'link' || operation.id).sort((left, right) => place.get(left) - place.get(right));
}

function armTemplateResourceEntries(template) {
  const resources = template?.resources ?? [];
  if (Array.isArray(resources)) return resources.map(rawResource => ({ symbolicName: null, rawResource }));
  if (resources && typeof resources === 'object') {
    return Object.entries(resources).map(([symbolicName, rawResource]) => ({ symbolicName, rawResource }));
  }
  return [];
}

const createsGroups = /^microsoft\.resources\/(?:resourcegroups|deployments)$/i;
const roleTypes = /^microsoft\.authorization\/role(?:assignments|definitions)$/i;
const needsGroup = ({ type, scope }) => scope === undefined && /^microsoft\./i.test(type) && !createsGroups.test(type) && !/^microsoft\.authorization\/(?:locks|policy\w+|role(?:assignments|definitions))$/i.test(type);
export const isRole = route => Boolean(route) && roleTypes.test(`${route.providerNamespace}/${route.typePath.split('/')[0]}`);

export const storedId = id => String(id).replace(/^(\/subscriptions\/[^/]+)\/resourceGroups\/[^/]+(\/providers\/Microsoft\.Authorization\/roleDefinitions\/[^/]+)$/i, '$1$2');

/** True for the route of a role assignment or definition at a subscription. Its scope is the subscription, which is no resource. */
export const isSubscriptionRole = route => Boolean(route?.scopeId) && !route.resourceGroupName;

/**
 * The location of each resource group that the template or a nested deployment in it creates, by its name in lower case.
 * It also refuses what cannot be deployed here, before the deployment around it has started and written anything.
 */
export function declaredGroupLocations(template, context) {
  const locations = {};
  for (const { rawResource: resource } of armTemplateResourceEntries(template)) {
    const misplaced = !context.__targetGroupName && needsGroup(resource);
    if (!(misplaced || createsGroups.test(resource.type)) || resource.existing === true) continue;
    for (const each of resource.copy === undefined ? [context] : copyContexts(resourceCopy(resource.copy), context, 'resource')) {
      const enabled = resource.condition === undefined || evaluateArmValue(resource.condition, each);
      if (enabled === false) continue;
      if (misplaced) {
        if (enabled !== true) continue;
        throw Object.assign(new Error(`A deployment to a subscription can only write resource groups, nested deployments, locks, policies and role assignments, not '${resource.type}'.`),
          { status: 501, code: 'GlobalStackUnsupportedResourceScope' });
      }
      if (resource.type.toLowerCase() === 'microsoft.resources/deployments') {
        try { if (enabled === true) Object.assign(locations, nestedGroupLocations(resource, each)); }
        catch (error) { if (error.status === 501 || error.certain) throw error; }
        continue;
      }
      const name = evaluateArmValue(resource.name, each), location = evaluateArmValue(resource.location, each);
      if (typeof name === 'string' && typeof location === 'string') locations[name.toLowerCase()] = location;
    }
  }
  return locations;
}

function nestedGroupLocations(resource, context) {
  const scope = nestedScope(resource, context), group = nestedResourceGroup(resource, context), { template, parameters = {} } = resource.properties;
  if (group && !armTemplateResourceEntries(template).some(({ rawResource }) => createsGroups.test(rawResource?.type))) return {};
  const values = Object.fromEntries(Object.entries(evaluateArmValue(parameters, context)).map(([name, entry]) => [name, hasDeferredExpression(entry) ? { value: deferredArmReference } : entry]));
  const deployment = { name: evaluateArmValue(resource.name, context), location: evaluateArmValue(resource.location, context) };
  return declaredGroupLocations(template, addTemplateVariables(template, parameterContext(template, values, { __resourceGroupName: group, ...scope, __targetGroupName: group, __deployment: deployment })));
}

export function expandDeploymentTemplate(request) {
  return withTemplateMeter(() => expandMeteredTemplate(request));
}

function expandMeteredTemplate({
  template,
  parameters = {},
  subscriptionId,
  resourceGroupName,
  resourceGroupLocation,
  resourceGroupLocations = {},
  inheritedParameters = {},
  deploymentOutputs = {},
  deferOutputFailures = false,
  deploymentName,
  deploymentMode,
  deploymentLocation,
  // Returns the value of a Key Vault secret a parameter refers to, or null when it is not held locally.
  secretReference = null,
  depth = 0,
}) {
  if (depth > templateLimits.deploymentDepth) throw templateError(`The nested deployment depth limit exceeded. Limit: '${templateLimits.deploymentDepth}'.`);
  const groupLocations = { ...resourceGroupLocations };
  // The group that template functions name. It is not the target in a nested template with the outer scope.
  const { __resourceGroupName: functionGroupName } = { __resourceGroupName: resourceGroupName, ...inheritedParameters };
  // templateResources maps each resource name declared in this template to its IDs, for reference('name').
  const symbolicResources = {}, templateResources = {}, cosmosAccountKinds = { ...inheritedParameters.__cosmosAccountKinds };
  if (resourceGroupName && resourceGroupLocation !== undefined) groupLocations[resourceGroupName.toLowerCase()] = resourceGroupLocation;
  const deployment = deploymentFunctionValue({ name: deploymentName ?? 'deployment', template, parameters, mode: deploymentMode ?? 'Incremental',
    location: deploymentLocation, resourceGroupScoped: Boolean(resourceGroupName) });
  if (!isPlainObject(template)) throw templateError('The deployment template must be an object.');
  for (const section of ['parameters', 'variables', 'outputs']) {
    if (template[section] !== undefined && !isPlainObject(template[section])) throw templateError(`The template ${section} must be an object.`);
  }
  if (template.resources !== undefined && (template.resources === null || typeof template.resources !== 'object')) throw templateError('The template resources must be an array or an object.');
  const eachResource = resources => {
    for (const { rawResource } of resources) {
      if (!isPlainObject(rawResource)) throw templateError('A template resource must be an object.');
      if (rawResource.resources !== undefined && (rawResource.resources === null || typeof rawResource.resources !== 'object')) throw templateError('The resources of a template resource must be an array or an object.');
      eachResource(armTemplateResourceEntries(rawResource));
    }
  };
  eachResource(armTemplateResourceEntries(template));
  for (const [name, output] of Object.entries(template.outputs ?? {})) {
    if (!isPlainObject(output)) throw templateError(`The template output '${name}' must be an object.`);
  }
  checkTemplateCounts(template);
  const parameterViolation = violation => {
    if (!violation) return;
    if (!violation.unsupported) throw templateError(violation.message);
    const error = new Error('A template parameter value that is not given inline is resolved only when it is a Key Vault reference to a vault and secret held by the local Key Vault.');
    error.code = 'GlobalStackTemplateParameterNotImplemented'; error.status = 501; throw error;
  };
  if (isPlainObject(parameters) && secretReference) {
    parameters = Object.fromEntries(Object.entries(parameters).map(([name, entry]) => {
      const reference = isPlainObject(entry) && !Object.hasOwn(entry, 'value') && isPlainObject(entry.reference) ? entry.reference : null;
      const value = reference ? secretReference(reference) : null;
      return [name, typeof value === 'string' ? { value } : entry];
    }));
  }
  // Missing and undeclared values are reported before any default value is evaluated.
  parameterViolation(templateParameterViolation(template, parameters ?? {}, null, inheritedParameters));
  const parameterValues = parameterContext(template, parameters ?? {}, {
    ...inheritedParameters,
    __subscriptionId: subscriptionId,
    __resourceGroupName: functionGroupName,
    __resourceGroupLocation: groupLocations[functionGroupName?.toLowerCase()],
    __targetGroupName: resourceGroupName,
    __deployment: deployment,
  });
  parameterViolation(templateParameterViolation(template, parameters ?? {}, name => parameterValues[name], inheritedParameters));
  // The response and the deployment record carry these values.
  if (depth === 0) for (const name of Object.keys(template.parameters ?? {})) expandedPart(parameterValues[name], deployment);
  const context = addTemplateVariables(template, {
    ...parameterValues,
    __subscriptionId: subscriptionId,
    __resourceGroupName: functionGroupName,
    __targetGroupName: resourceGroupName,
    __deploymentOutputs: deploymentOutputs,
    __deferResourceReferences: true,
    __symbolicResources: symbolicResources,
    __templateResources: templateResources,
    __cosmosAccountKinds: cosmosAccountKinds,
    __deployment: deployment,
  });
  for (const { rawResource } of armTemplateResourceEntries(template)) {
    if (String(rawResource?.type).toLowerCase() !== 'microsoft.documentdb/databaseaccounts' || rawResource.copy) continue;
    // A name or kind that needs deployment-time state is left to the stored account.
    try { cosmosAccountKinds[String(evaluateArmValue(rawResource.name, context)).toLowerCase()] = evaluateArmValue(rawResource.kind, context); } catch { /* resolved later */ }
  }
  // Resolve group locations before nested templates, regardless of declaration order.
  Object.assign(groupLocations, declaredGroupLocations(template, context));
  const operations = [];
  const symbolicResourceNames = new Map();
  const deploymentContext = context;
  const groupScope = group => `/subscriptions/${subscriptionId}${group ? `/resourceGroups/${group}` : ''}`;
  const deploymentScope = groupScope(resourceGroupName), functionScope = groupScope(functionGroupName);
  // In a dependsOn entry of an outer scope template, resourceId() names the group of the parent.
  const functionIds = ids => functionScope === deploymentScope ? [] : ids.filter(id => id.startsWith(`${deploymentScope}/providers/`)).map(id => functionScope + id.slice(deploymentScope.length));
  const declare = (symbolicName, name, id) => {
    if (!symbolicName) return;
    symbolicResourceNames.set(symbolicName, name);
    symbolicResources[symbolicName.toLowerCase()] = id;
  };
  const declareName = (name, id) => {
    const key = String(name).toLowerCase();
    if (!(templateResources[key] ??= []).some(known => known.toLowerCase() === id.toLowerCase())) templateResources[key].push(id);
  };
  const declared = dependencyNames();
  const declareTarget = (operation, { symbolicName, copyName, index, type, name, ids, loose = [] }) => declared.declare({
    symbolic: symbolicName ? [symbolicName, ...(copyName ? [`${symbolicName}[${index}]`] : [])] : [],
    exact: [name, copyName, `${type}/${name}`, ...ids, String(ids[0]).split('/providers/').at(-1)],
    loose: [String(name).split('/').at(-1), ...loose, ...functionIds([...ids, ...loose])],
  }, operation);
  // The second ID is the one that subscriptionResourceId() gives for a resource group.
  const resourceGroupIds = (type, name) => [`/subscriptions/${subscriptionId}/resourceGroups/${name}`, `/subscriptions/${subscriptionId}/providers/${type}/${name}`];
  const dependsOnOf = value => {
    const entries = value === undefined || value === null ? [] : [].concat(value);
    for (const entry of entries) if (typeof entry !== 'string' || !entry) throw templateError('A dependsOn entry must be a non-empty string.');
    return entries;
  };
  const addOperation = operation => { operations.push(Object.assign(operation, { requires: new Set(), elsewhere: operation.existing ? [operation.existing.toLowerCase()] : [] })); return operation; };
  const stringField = (value, field, resource) => {
    startValue(value, field);
    if (typeof value !== 'string' || !value) throw templateError(`The template resource '${String(resource?.name ?? resource?.type ?? '').slice(0, 200)}' is not valid: the ${field} must be a non-empty string.`);
    return value;
  };
  const writes = new Set();
  const declareWrite = id => {
    if (writes.has(id.toLowerCase())) throw templateError(`The resource '${id}' is defined multiple times in a template.`);
    writes.add(id.toLowerCase());
  };
  let resourceCount = 0;
  function emitResource(rawResource, symbolicName = null, parentResource = null, context = deploymentContext, copyName = null) {
    if (!isPlainObject(rawResource)) throw templateError('A template resource must be an object.');
    const named = { symbolicName, copyName, index: context.__copyIndex };
    const declareSymbol = (name, id) => {
      declare(symbolicName, name, id);
      if (symbolicName && copyName) declare(`${symbolicName}[${context.__copyIndex}]`, name, id);
    };
    if (rawResource.copy !== undefined) {
      const { copy: rawCopy, ...resource } = rawResource;
      const copy = resourceCopy(rawCopy);
      const iterations = copyContexts(copy, context, 'resource');
      if (!iterations.length) {
        declared.declare({ symbolic: [symbolicName], exact: [copy.name] }, null);
        declared.incomplete();
      }
      for (const iteration of iterations) emitResource(resource, symbolicName, parentResource, iteration, copy.name);
      return;
    }
    if (rawResource.condition !== undefined) {
      const { condition, ...unconditional } = rawResource;
      startValue(evaluateArmValue(condition, context), 'condition');
      const enabled = evaluateArmValue(condition, { ...context, __deferResourceReferences: false });
      if (typeof enabled !== 'boolean') {
        operations.push({ kind: 'error', status: 400, code: 'InvalidTemplate', message: 'A resource condition must evaluate to a boolean.' });
        return;
      }
      // A resource whose condition is false is not deployed, as on Azure. It can still be named in dependsOn.
      if (!enabled) {
        if (parentResource || armTemplateResourceEntries(rawResource).length) declared.incomplete();
        try {
          const type = evaluateArmValue(rawResource.type, context), name = evaluateArmValue(rawResource.name, context);
          const lowerType = String(type).toLowerCase();
          declareTarget(null, { ...named, type, name, ids: lowerType === 'microsoft.resources/resourcegroups' ? resourceGroupIds(type, name)
            : [lowerType === 'microsoft.resources/deployments' ? deploymentResourceId(subscriptionId, resourceGroupName, name)
              : `${deploymentScope}/providers/${armResourcePath(type, String(name).split('/'))}`],
          loose: [`${deploymentScope}/providers/${type}/${name}`] });
        } catch {
          declared.declare({ symbolic: [symbolicName], exact: [copyName] }, null);
          declared.incomplete();
        }
        return;
      }
      rawResource = unconditional;
    }
    if (rawResource.existing !== true && ++resourceCount > templateLimits.resources) throw templateError(`The number of template resources limit exceeded. Limit: '${templateLimits.resources}'.`);
    stringField(rawResource.type, 'type', rawResource);
    if (rawResource.type.toLowerCase() === 'microsoft.resources/resourcegroups') {
      startValue(evaluateArmValue(rawResource.name, context), 'name');
      const resource = evaluateArmValue(rawResource, { ...context, __deferResourceReferences: false });
      expandedPart(resource, deployment);
      stringField(resource.name, 'name', rawResource);
      declareSymbol(resource.name, `/subscriptions/${subscriptionId}/resourceGroups/${resource.name}`);
      const target = { ...named, type: resource.type, name: resource.name, ids: resourceGroupIds(resource.type, resource.name) };
      const dependsOn = dependsOnOf(resource.dependsOn);
      if (rawResource.existing === true) { declareTarget(addOperation({ kind: 'link', dependsOn, existing: target.ids[0] }), target); return; }
      declareWrite(target.ids[0]);
      writtenResource();
      declareName(resource.name, `/subscriptions/${subscriptionId}/resourceGroups/${resource.name}`);
      declareTarget(addOperation({
        kind: 'resourceGroup',
        dependsOn,
        subscriptionId,
        name: resource.name,
        body: { location: resource.location, tags: resource.tags ?? {} },
      }), target);
      return;
    }
    if (rawResource.type.toLowerCase() === 'microsoft.resources/deployments') {
      const resource = {
        type: rawResource.type,
        name: evaluateArmValue(rawResource.name, context),
        properties: rawResource.properties ?? {},
      };
      const nestedParameters = {};
      for (const [name, definition] of Object.entries(resource.properties?.parameters ?? {})) {
        // A conditional module parameter compiles to one expression that yields the whole { value } entry.
        nestedParameters[name] = typeof definition === 'string' ? evaluateArmValue(definition, context)
          : isPlainObject(definition) && !Object.hasOwn(definition, 'value') && isPlainObject(definition.reference) ? { reference: evaluateArmValue(definition.reference, context) }
            : { value: evaluateArmValue(definition?.value, context) };
      }
      stringField(resource.name, 'name', rawResource);
      const nestedResourceGroupName = nestedResourceGroup(rawResource, context), nestedContext = nestedScope(resource, context);
      const nestedId = deploymentResourceId(subscriptionId, nestedResourceGroupName, resource.name);
      // resourceId() without a group names the group of this template, also for a module that deploys to another one.
      const target = { ...named, type: resource.type, name: resource.name, ids: [nestedId],
        loose: [deploymentResourceId(subscriptionId, resourceGroupName, resource.name)] };
      const dependsOn = dependsOnOf(evaluateArmValue(rawResource.dependsOn ?? [], context));
      if (rawResource.existing === true) {
        declareSymbol(resource.name, nestedId);
        declareTarget(addOperation({ kind: 'link', dependsOn, existing: nestedId }), target);
        return;
      }
      declareWrite(nestedId);
      declareName(resource.name, nestedId);
      const expandNested = parameterValues => {
        for (const [name, entry] of Object.entries(parameterValues)) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            const error = new Error(`The nested deployment parameter '${name}' must be an object with a value.`); error.code = 'InvalidTemplate'; error.status = 400; throw error;
          }
        }
        const nested = expandDeploymentTemplate({
          template: resource.properties?.template,
          parameters: parameterValues,
          subscriptionId,
          resourceGroupName: nestedResourceGroupName,
          resourceGroupLocations: groupLocations,
          inheritedParameters: nestedContext,
          deploymentOutputs,
          deploymentName: resource.name,
          deploymentMode: resource.properties?.mode,
          deploymentLocation: evaluateArmValue(rawResource.location, context),
          secretReference,
          depth: depth + 1,
        });
        for (const operation of nested.operations) operation.deployments = [...operation.deployments ?? [], nestedId.toLowerCase()];
        deploymentOutputs[nestedId.toLowerCase()] = nested.outputs;
        deploymentOutputs[resource.name] = nested.outputs;
        return nested;
      };
      declareSymbol(resource.name, nestedId);
      if (hasDeferredExpression(nestedParameters)) {
        // Azure evaluates a nested deployment's parameters when that deployment starts, after its dependencies.
        // Parameters that read a resource cannot be resolved here, so the module is expanded when it is reached.
        declareTarget(addOperation({
          kind: 'deployment',
          id: nestedId,
          dependsOn,
          reads: [nestedParameters, context],
          expand: readers => expandNested(finishArmValue(nestedParameters, context, readers)),
        }), target);
        return;
      }
      // What a module writes waits for what the module depends on, and what depends on the module waits for all of it.
      // Both go through a link, so that they also hold for a module that writes nothing.
      const end = addOperation({ kind: 'link', id: nestedId }), start = addOperation({ kind: 'link', id: nestedId, dependsOn, end });
      const written = expandNested(finishArmValue(nestedParameters, context)).operations;
      for (const operation of written) operation.requires?.add(start);
      operations.push(...written);
      for (const operation of [start, ...written]) end.requires.add(operation);
      declareTarget(end, target);
      return;
    }
    // A deployment that a policy starts while another one writes does not add to the count of that one.
    if (rawResource.existing !== true && (depth > 0 || !writingTemplate())) writtenResource();
    const resource = evaluateArmValue(rawResource, context);
    expandedPart(resource, deployment);
    stringField(resource.type, 'type', rawResource);
    stringField(resource.name, 'name', rawResource);
    if (parentResource) {
      const childType = String(resource.type);
      const childName = String(resource.name);
      // A child may repeat its parent's type in another case than the parent was read in.
      resource.type = childType.toLowerCase().startsWith(`${parentResource.type.toLowerCase()}/`) ? childType : `${parentResource.type}/${childType}`;
      const typeSegments = resource.type.split('/').slice(1);
      const nameSegments = childName.split('/');
      resource.name = nameSegments.length >= typeSegments.length ? childName : `${parentResource.name}/${childName}`;
    }
    if (resource.parent) {
      const parentName = symbolicResourceNames.get(resource.parent) ?? evaluateArmValue(resource.parent, context);
      resource.name = `${parentName}/${resource.name}`;
      delete resource.parent;
    }
    // A template names its type in any case, as a request path does.
    resource.type = canonicalResourceType(resource.type).type;
    const [providerNamespace, ...types] = resource.type.split('/');
    const names = String(resource.name).split('/');
    if (!types.length || types.length !== names.length || names.some(name => !name) || types.some(type => !type)) {
      throw templateError(`The template resource '${resource.name}' for type '${resource.type}' has incorrect segment lengths. A nested resource type must have identical number of segments as its resource name. A root resource type must have segment length one greater than its resource name. Please see https://aka.ms/arm-syntax-resources for usage details.`);
    }
    const typePath = types.flatMap((type, index) => [type, names[index]]).join('/');
    if ((parentResource || rawResource.parent) && databaseSetting({ providerNamespace, typePath })) {
      throw templateError('Database settings require a top level resource with the full type and name.');
    }
    const ownId = `${deploymentScope}/providers/${providerNamespace}/${typePath}`;
    const target = { ...named, type: resource.type, name: resource.name, ids: [ownId] };
    const dependsOn = dependsOnOf(resource.dependsOn);
    if (rawResource.existing === true) {
      // An existing resource is only read: it is declared so that it can be referenced, and never written.
      const group = resource.resourceGroup ?? (resource.subscriptionId === undefined ? resourceGroupName : undefined);
      const base = resource.scope === undefined ? `/subscriptions/${resource.subscriptionId ?? subscriptionId}${group ? `/resourceGroups/${group}` : ''}`
        : String(resource.scope).startsWith('/') ? String(resource.scope).replace(/\/$/, '') : `${deploymentScope}/providers/${resource.scope}`;
      const id = `${base}/providers/${providerNamespace}/${typePath}`;
      declareSymbol(resource.name, id);
      declareTarget(addOperation({ kind: 'link', dependsOn, existing: id }), { ...target, ids: [id], loose: [ownId] });
      return;
    }
    if (resource.type === 'Microsoft.Web/sites' && typeof resource.kind === 'string' && isFunctionAppKind(resource.kind)
      && !hasDeferredExpression(typeof resource.properties === 'string' ? resource.properties : resource.properties?.reserved)) {
      const error = functionAppPropertiesError(resource.properties);
      if (error) throw templateError(error);
    }
    let scopeId;
    if (resource.scope !== undefined) {
      const groupId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}`;
      scopeId = canonicalResourceId(String(resource.scope).startsWith('/') ? String(resource.scope) : `${groupId}/providers/${resource.scope}`);
      // Without its scope the ID can be that of another resource.
      Object.assign(target, { ids: [`${scopeId}/providers/${providerNamespace}/${typePath}`], loose: [ownId] });
      const scopeRoute = providerRouteFromResourceId(scopeId);
      const supported = ['Microsoft.Authorization/locks', 'Microsoft.EventGrid/eventSubscriptions', 'Microsoft.Insights/diagnosticSettings', 'Microsoft.Authorization/roleAssignments',
        'Microsoft.Authorization/policyAssignments', 'Microsoft.Authorization/policyExemptions'].includes(resource.type);
      if (!supported || !scopeRoute || scopeRoute.subscriptionId !== subscriptionId || scopeRoute.resourceGroupName !== resourceGroupName) {
        declareTarget(addOperation({ kind: 'error', status: 501, code: 'GlobalStackUnsupportedResourceScope', message: 'Only supported resource extensions in the deployment resource group are emulated.' }), target);
        return;
      }
    } else if (!resourceGroupName && roleTypes.test(resource.type)) scopeId = deploymentScope;
    declareWrite(target.ids[0]);
    // The resource keeps the scope it was made in; a large one takes a table of its own.
    const scopeKeys = Object.keys(context).length;
    kept(scopeKeys * (scopeKeys > 128 ? 24 : 4));
    const operation = addOperation({
      kind: 'resource',
      dependsOn,
      evaluationContext: context,
      providerRoute: {
        ...(scopeId ? { scopeId } : {}),
        subscriptionId,
        resourceGroupName,
        providerNamespace,
        typePath,
      },
      apiVersion: resource.apiVersion,
      ...(inheritedParameters.__strictValidation && resource.zones !== undefined ? { zones: resource.zones } : {}),
      body: Object.fromEntries(['location', 'sku', 'kind', 'properties', 'identity', 'tags', ...(zonalNetworkTypes.has(resource.type) ? ['zones'] : [])]
        .filter(key => resource[key] !== undefined)
        .map(key => [key, resource[key]])),
    });
    operation.reads = [operation.body, context];
    declareTarget(operation, target);
    declareSymbol(resource.name, `${scopeId ?? deploymentScope}/providers/${providerNamespace}/${typePath}`);
    declareName(resource.name, `${scopeId ?? deploymentScope}/providers/${providerNamespace}/${typePath}`);
    for (const { symbolicName: childSymbolicName, rawResource: childRawResource } of armTemplateResourceEntries(rawResource)) {
      emitResource(childRawResource, childSymbolicName, resource, context);
    }
  }

  for (const { symbolicName, rawResource } of armTemplateResourceEntries(template)) {
    emitResource(rawResource, symbolicName);
  }
  // The operations of a nested deployment were resolved with the names of their own template.
  for (const operation of operations) if (operation.dependsOn) { declared.resolve(operation); delete operation.dependsOn; }
  for (const { end, elsewhere } of operations) for (const operation of end?.requires ?? []) if (operation.end !== end) operation.elsewhere?.push(...elsewhere);
  // A limit passed inside a tolerated failure above still refuses the template.
  step(0);
  let outputs;
  try {
    outputs = templateOutputs(template, context);
    expandedPart(outputs, deployment);
  } catch (error) {
    if (!deferOutputFailures || !error.evaluationFailed) throw error;
    return { operations: sortDeploymentOperations(operations), outputFailed: true, deploymentOutputs, evaluationContext: context };
  }
  // Outputs that read a resource are resolved after deployment; keep the scope they must be resolved in.
  Object.defineProperty(outputs, '__evaluationContext', { value: context, enumerable: false });
  if (deploymentName) deploymentOutputs[deploymentName] = outputs;
  return {
    operations: sortDeploymentOperations(operations),
    outputs,
    deploymentOutputs,
    evaluationContext: context,
  };
}

// ARM reports the service itself when a gateway is absent. A missing API
// inside an existing service still follows the normal nested resource rules.
function missingApiManagementService(route, parent, store) {
  if (route.providerNamespace.toLowerCase() !== 'microsoft.apimanagement') return false;
  const [type, name] = route.typePath.split('/');
  if (type.toLowerCase() !== 'service') return false;
  const typePath = `${type}/${name}`;
  return parent.typePath === typePath || !store.getResource({ ...route, typePath });
}

export function azureNotFoundFor({ method, resourceType, providerRoute, store }) {
  const providerResourceNotFound = new Set([
    'Microsoft.ApiManagement/service/apis',
    'Microsoft.DBforMySQL/flexibleServers/databases',
    'Microsoft.DBforPostgreSQL/flexibleServers/databases',
    'Microsoft.DocumentDB/databaseAccounts/tables',
    'Microsoft.DocumentDB/databaseAccounts/sqlDatabases',
    'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers',
    'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/storedProcedures',
    'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/userDefinedFunctions',
    'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/triggers',
  ]);
  if (method === 'GET' && missingParentReadTypes.has(resourceType)) providerResourceNotFound.add(resourceType);
  const getUsesResourceNotFound = new Set([
    'Microsoft.Cdn/profiles/afdEndpoints',
    'Microsoft.Cdn/profiles/endpoints',
    'Microsoft.ContainerRegistry/registries/replications',
    'Microsoft.ContainerRegistry/registries/webhooks',
    'Microsoft.DataMigration/services/projects',
    'Microsoft.DataMigration/services/projects/tasks',
    'Microsoft.Synapse/workspaces/sqlPools',
  ]);
  // AKS names the absent cluster even on a nested agent pool profile.
  // An existing cluster with a missing pool keeps the parent error.
  if (method === 'GET' && resourceType.toLowerCase().startsWith('microsoft.containerservice/managedclusters/')) {
    const typePath = providerRoute.typePath.split('/').slice(0, 2).join('/');
    if (!store.getResource({ ...providerRoute, typePath })) providerResourceNotFound.add(resourceType);
  }
  const collectionUsesParentNotFound = new Set([
    'Microsoft.NetApp/netAppAccounts/capacityPools/volumes',
    'Microsoft.Network/privateEndpoints/privateDnsZoneGroups',
  ]);
  const parent = nearestCapabilityParentRoute(providerRoute);
  const isCollection = isCollectionRoute(providerRoute);
  // For Web reads, a slot collection and hostname bindings report a missing
  // parent. Slot items and function routes instead identify the absent site.
  if (method === 'GET' && parent && resourceType.toLowerCase().startsWith('microsoft.web/sites/')) {
    const [sites, name, child] = providerRoute.typePath.split('/');
    const target = child.toLowerCase();
    const slotList = target === 'slots' && isCollection && resourceType.toLowerCase() === 'microsoft.web/sites/slots';
    if (!slotList && target !== 'hostnamebindings' && !store.getResource({ ...providerRoute, typePath: `${sites}/${name}` })) {
      return {
        status: 404,
        code: 'ResourceNotFound',
        message: `The Resource '${sites}/${name}' under resource group '${providerRoute.resourceGroupName}' was not found.`,
      };
    }
  }
  if (isCollection && collectionUsesParentNotFound.has(resourceType) && (!parent || !store.getResource(parent))) {
    return {
      status: 404,
      code: 'ParentResourceNotFound',
      message: `The parent resource for ${providerRoute.typePath} was not found.`,
    };
  }
  if (parent) {
    const parentResource = store.getResource(parent);
    if (!parentResource) {
      if (providerResourceNotFound.has(resourceType)
        || (method === 'GET' && missingApiManagementService(providerRoute, parent, store))
        || (method === 'GET' && !isCollection && getUsesResourceNotFound.has(resourceType))) {
        return {
          status: 404,
          code: 'ResourceNotFound',
          message: `The Resource '${providerRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`,
        };
      }
      return {
        status: 404,
        code: 'ParentResourceNotFound',
        message: `The parent resource for ${providerRoute.typePath} was not found.`,
      };
    }
    if (method === 'GET' && !isCollection && resourceType === 'Microsoft.ServiceBus/namespaces/queues'
      && String(parentResource.sku?.name ?? parentResource.sku?.tier).toLowerCase() === 'basic') {
      return { status: 404, code: 'EntityNotFound', message: 'The messaging entity was not found in this namespace.' };
    }
  }

  if (method === 'GET' || (method === 'DELETE' && resourceType === 'Microsoft.Storage/storageAccounts/managementPolicies')) {
    return {
      status: 404,
      code: 'ResourceNotFound',
      message: `The Resource '${providerRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`,
    };
  }

  if (method === 'DELETE') {
    return {
      status: 204,
      body: undefined,
    };
  }

  return null;
}

// These providers return the same missing-resource code for list and item reads.
const missingParentReadTypes = new Set([
  'Microsoft.CognitiveServices/accounts/deployments',
  'Microsoft.CognitiveServices/accounts/models',
  'Microsoft.CognitiveServices/accounts/raiPolicies',
  'Microsoft.CognitiveServices/accounts/usages',
  'Microsoft.Search/searchServices/privateEndpointConnections',
  'Microsoft.Search/searchServices/privateLinkResources',
  'Microsoft.Search/searchServices/sharedPrivateLinkResources',
]);

export function webAppConfigRoute(providerRoute) {
  if (providerRoute.providerNamespace !== 'Microsoft.Web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 4) return null;
  if (parts[0] !== 'sites' || parts[2] !== 'config') return null;
  return {
    siteRoute: {
      subscriptionId: providerRoute.subscriptionId,
      resourceGroupName: providerRoute.resourceGroupName,
      providerNamespace: providerRoute.providerNamespace,
      typePath: `${parts[0]}/${parts[1]}`,
    },
    configName: parts[3],
  };
}

export function synthesizeWebAppConfig({ providerRoute, apiVersion, store }) {
  const configRoute = webAppConfigRoute(providerRoute);
  if (!configRoute || configRoute.configName !== 'web') return null;
  const site = store.getResource(configRoute.siteRoute);
  if (!site) return null;
  return {
    id: `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/${providerRoute.providerNamespace}/${providerRoute.typePath}`,
    name: `${site.name}/web`,
    type: 'Microsoft.Web/sites/config',
    location: site.location,
    properties: {
      ...(site.properties?.siteConfig ?? {}),
    },
    apiVersion,
  };
}
