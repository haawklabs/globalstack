import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workspaceRoot } from '../../packages/workspace-utils/src/index.mjs';
import { buildAzureLiveApiCatalog } from '../../packages/core/src/azure-live-api-catalog.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { neutralizeCaptureText } from '../capture/capture-redaction.mjs';

const root = workspaceRoot(import.meta.url);
const outRoot = join(root, 'dist', 'conformance');
const fixtureRoot = join(root, 'fixtures', 'azure-captures');
const localExpectationsPath = join(root, 'fixtures', 'local-expectations', 'azure-derived-local-expectations.json');
const args = new Map(process.argv.slice(2).map(arg => {
  const [key, ...rest] = arg.replace(/^--/, '').split('=');
  return [key, rest.length ? rest.join('=') : 'true'];
}));

const target = args.get('target') ?? 'local';
const capabilityFilter = args.get('capability');
const resourceTypeFilter = args.get('resource-type');
const operationFilter = args.get('operation');
const caseFilter = args.get('case');
const runAllAzure = args.get('all') === 'true';
const limit = Number(args.get('limit') ?? 0);
const emptyGuid = '00000000-0000-0000-0000-000000000000';
const configuredSubscriptionId = [process.env.AZURE_SUBSCRIPTION_ID, process.env.ARM_SUBSCRIPTION_ID]
  .find(value => value && value.trim())?.trim();
const configuredTenantId = [process.env.AZURE_TENANT_ID, process.env.ARM_TENANT_ID]
  .find(value => value && value.trim())?.trim();
let subscriptionId = configuredSubscriptionId ?? emptyGuid;
let tenantId = configuredTenantId ?? emptyGuid;
const location = process.env.AZURE_LOCATION ?? 'eastus';
const mysqlSeedLocation = process.env.GLOBALSTACK_AZURE_MYSQL_SEED_LOCATION ?? 'westus2';
const cleanupVerifyAttempts = Number(process.env.GLOBALSTACK_AZURE_CLEANUP_VERIFY_ATTEMPTS ?? 24);
const cleanupVerifyDelayMs = Number(process.env.GLOBALSTACK_AZURE_CLEANUP_VERIFY_DELAY_MS ?? 5000);
const azureRequestTimeoutMs = Number(process.env.GLOBALSTACK_AZURE_REQUEST_TIMEOUT_MS ?? 300000);
const azureRequestAttempts = Number(process.env.GLOBALSTACK_AZURE_REQUEST_ATTEMPTS ?? 4);
const azureRequestRetryDelayMs = Number(process.env.GLOBALSTACK_AZURE_REQUEST_RETRY_DELAY_MS ?? 5000);
let azureAccessToken;
let azureAccessTokenAt = 0;
let localExpectationMap;
let azureAccountContext;
const azureCaptureSalt = process.env.GLOBALSTACK_AZURE_CAPTURE_SALT ?? new Date().toISOString();
// A long-lived resource group for repeated runs: no resource group is created or deleted per case, every resource a
// case creates is deleted and verified, and cases are paced so runs do not look like bursts of create/delete churn.
const sharedResourceGroup = process.env.GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP ?? null;
const casePauseMs = Number(process.env.GLOBALSTACK_AZURE_CASE_PAUSE_MS ?? (sharedResourceGroup ? 3000 : 0));
let sharedGroupReady = null;

function run(command, commandArgs, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, {
      cwd: opts.cwd ?? root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function sanitize(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(sanitize);
  if (typeof value === 'object') {
    const out = {};
    for (const [key, nested] of Object.entries(value)) {
      const lower = key.toLowerCase();
      out[key] = lower.includes('secret') || lower.includes('password') || lower.includes('token') || lower.includes('key')
        ? '<redacted>'
        : sanitize(nested);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replaceAll(subscriptionId, '<subscription-id>')
      .replaceAll(tenantId, '<tenant-id>');
  }
  return value;
}

// Azure request, correlation and operation IDs identify a real subscription's operations; fixtures keep their shape
// with stable placeholders numbered in order of first appearance.
const guidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
function normalizeOperationIds(headers, body) {
  const seen = new Map();
  const placeholder = guid => {
    const key = guid.toLowerCase();
    if (!seen.has(key)) seen.set(key, `10000000-0000-4000-8000-${String(seen.size + 1).padStart(12, '0')}`);
    return seen.get(key);
  };
  const operationHeader = name => /request-id|correlation|routing|location|operation|activity/i.test(name);
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!operationHeader(name) || typeof value !== 'string') { out[name] = value; continue; }
    out[name] = /routing-request-id/i.test(name)
      ? value.replace(/^([A-Z0-9]+):\d{8}T\d{6}Z:.*$/i, '$1:20260101T000000Z:00000000-0000-0000-0000-000000000000')
      : value.replace(guidPattern, placeholder);
  }
  const text = JSON.stringify(body ?? null).replace(/(asyncoperations|operationresults|operationStatuses|operations)\/([0-9a-f-]{36})/gi, (_, kind, guid) => `${kind}/${placeholder(guid)}`);
  return { headers: out, body: JSON.parse(text) };
}

function sanitizeOperationUrl(value) {
  const redacted = String(value)
    .replaceAll(subscriptionId, '<subscription-id>')
    .replaceAll(tenantId, '<tenant-id>');
  try {
    const url = new URL(redacted);
    const apiVersion = url.searchParams.get('api-version');
    url.search = apiVersion ? `api-version=${apiVersion}&redacted=true` : 'redacted=true';
    return url.toString();
  } catch {
    return redacted.replace(/\?.*$/, '?redacted=true');
  }
}

function suffixFor(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 10);
}

function fixtureIdFor(call, variance) {
  return `${call.id}.${variance.id}`.replace(/[^a-zA-Z0-9._-]/g, '-');
}

async function loadLocalExpectationMap() {
  if (localExpectationMap) return localExpectationMap;
  localExpectationMap = new Map();
  const text = await readFile(localExpectationsPath, 'utf8').catch(() => '');
  if (!text) return localExpectationMap;
  const parsed = JSON.parse(text);
  for (const expectation of parsed.expectations ?? []) {
    localExpectationMap.set(expectation.id, expectation);
  }
  return localExpectationMap;
}

function valuesFor(call, varianceId, salt = '') {
  const suffix = suffixFor(`${call.capabilityId}-${call.resourceType}-${varianceId}-${salt}`);
  return {
    subscriptionId,
    resourceGroupName: `rg-gs-conf-${suffix}`.slice(0, 60),
    location,
    tenantId,
    serverFarmId: `/subscriptions/${subscriptionId}/resourceGroups/rg-gs-conf-${suffix}/providers/Microsoft.Web/serverfarms/plan-${suffix}`,
    storageAccountsName: `gs${suffix}`.replace(/[^a-z0-9]/g, '').slice(0, 24),
    containersName: `c${suffix}`.replace(/[^a-z0-9-]/g, '').slice(0, 63),
    queuesName: `q${suffix}`.replace(/[^a-z0-9-]/g, '').slice(0, 63),
    sharesName: `share${suffix}`.replace(/[^a-z0-9-]/g, '').slice(0, 63),
    sitesName: `site-${suffix}`.slice(0, 60),
    serverfarmsName: `plan-${suffix}`.slice(0, 40),
    serviceName: `apim-${suffix}`.slice(0, 40),
    apisName: `api-${suffix}`.slice(0, 40),
    userAssignedIdentitiesName: `id-${suffix}`.slice(0, 40),
    roleAssignmentsName: '11111111-1111-4111-8111-111111111111',
    roleDefinitionsName: '22222222-2222-4222-8222-222222222222',
    vaultsName: `kv-${suffix}`.slice(0, 24),
    secretsName: `secret-${suffix}`.slice(0, 60),
    keysName: `key-${suffix}`.slice(0, 60),
    flexibleServersName: `db-${suffix}`.slice(0, 40),
    databasesName: `db${suffix}`.slice(0, 40),
    databaseAccountsName: `cosmos-${suffix}`.slice(0, 40),
    sqlDatabasesName: `sqldb${suffix}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40),
    tablesName: `table${suffix}`.slice(0, 40),
    namespacesName: `ns-${suffix}`.slice(0, 40),
    topicsName: `topic-${suffix}`.slice(0, 40),
    rulesName: `rule-${suffix}`,
    subscriptionsName: `sub-${suffix}`.slice(0, 40),
    eventSubscriptionsName: `sub-${suffix}`.slice(0, 40),
    registriesName: `acr${suffix}`.replace(/[^a-zA-Z0-9]/g, '').slice(0, 40),
    storedProceduresName: 'readSettings',
    userDefinedFunctionsName: 'readSettings',
    triggersName: 'readSettings',
    scopeMapsName: `scope-${suffix}`,
    managedClustersName: `aks-${suffix}`.slice(0, 40),
    workspacesName: `ws-${suffix}`.slice(0, 40),
    diagnosticSettingsName: `diag-${suffix}`.slice(0, 40),
    metricAlertsName: `alert-${suffix}`.slice(0, 40),
    actionGroupsName: `ag-${suffix}`.slice(0, 40),
    virtualNetworksName: `vnet-${suffix}`.slice(0, 40),
    privateEndpointsName: `pe-${suffix}`.slice(0, 40),
    privateDnsZonesName: `${suffix}.internal`,
    virtualNetworkLinksName: `link-${suffix}`.slice(0, 40),
    redisName: `redis-${suffix}`.slice(0, 40),
    redisEnterpriseName: `redisent-${suffix}`.slice(0, 40),
    workflowsName: `workflow-${suffix}`.slice(0, 40),
    dnsZonesName: `${suffix}.example.test`,
    AName: `a-${suffix}`.slice(0, 40),
    AAAAName: `aaaa-${suffix}`.slice(0, 40),
    CAAName: `caa-${suffix}`.slice(0, 40),
    CNAMEName: `cname-${suffix}`.slice(0, 40),
    MXName: `mx-${suffix}`.slice(0, 40),
    NSName: `ns-${suffix}`.slice(0, 40),
    PTRName: `ptr-${suffix}`.slice(0, 40),
    SOAName: '@',
    SRVName: `_service._tcp.${suffix}`.slice(0, 60),
    TXTName: `txt-${suffix}`.slice(0, 40),
    applicationGatewaysName: `agw-${suffix}`.slice(0, 40),
    loadBalancersName: `lb-${suffix}`.slice(0, 40),
    profilesName: `cdn-${suffix}`.slice(0, 40),
    afdEndpointsName: `afd-${suffix}`.slice(0, 40),
    endpointsName: `endpoint-${suffix}`.slice(0, 40),
    securityPoliciesName: `security-${suffix}`.slice(0, 40),
    ApplicationGatewayWebApplicationFirewallPoliciesName: `waf-${suffix}`.slice(0, 40),
    systemTopicsName: `system-${suffix}`.slice(0, 40),
    netAppAccountsName: `netapp-${suffix}`.slice(0, 40),
    capacityPoolsName: `pool-${suffix}`.slice(0, 40),
    volumesName: `volume-${suffix}`.slice(0, 40),
    eventhubsName: `hub-${suffix}`.slice(0, 40),
    sqlPoolsName: `sqlpool${suffix}`.slice(0, 40),
    configurationStoresName: `cfg${suffix}`.replace(/[^a-z0-9]/g, '').slice(0, 40),
    projectsName: `project-${suffix}`.slice(0, 40),
    managedEnvironmentsName: `env-${suffix}`.slice(0, 40),
    containerAppsName: `app-${suffix}`.slice(0, 40),
  };
}

function interpolate(value, replacements) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(/\{([^}]+)\}/g, (_, key) => replacements[key] ?? `{${key}}`);
  }
  if (Array.isArray(value)) return value.map(item => interpolate(item, replacements));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, interpolate(nested, replacements)]));
  }
  return value;
}

async function httpJson(baseUrl, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text.slice(0, 500);
  }
  return { status: response.status, body: parsed };
}

async function withLocalArm(fn) {
  const server = createArmServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function azRest(method, path, body) {
  void method;
  void path;
  void body;
  throw new Error('azRest is no longer used; use azureRequest so status codes and headers are captured directly.');
}

async function getAzureAccessToken() {
  // Runs with throttle waits outlive a token; refresh well before the usual hour.
  if (azureAccessToken && Date.now() - azureAccessTokenAt < 30 * 60 * 1000) return azureAccessToken;
  const result = await run('az', [
    'account',
    'get-access-token',
    '--resource',
    'https://management.azure.com/',
    '--query',
    'accessToken',
    '--output',
    'tsv',
  ]);
  if (result.code !== 0 || !result.stdout.trim()) {
    throw new Error(`Unable to get Azure access token: ${result.stderr || result.stdout}`);
  }
  azureAccessToken = result.stdout.trim();
  azureAccessTokenAt = Date.now();
  return azureAccessToken;
}

async function getAzureAccountContext() {
  if (azureAccountContext) return azureAccountContext;
  const result = await run('az', ['account', 'show', '--output', 'json']);
  if (result.code !== 0 || !result.stdout.trim()) {
    throw new Error(`Unable to get Azure account context: ${result.stderr || result.stdout}`);
  }
  azureAccountContext = JSON.parse(result.stdout);
  return azureAccountContext;
}

async function loadExistingFixture(fixturePath) {
  try {
    return JSON.parse(await readFile(fixturePath, 'utf8'));
  } catch {
    // fall through
  }
  const relativePath = fixturePath.startsWith(`${root}/`) ? fixturePath.slice(root.length + 1) : fixturePath;
  const result = await run('git', ['show', `HEAD:${relativePath}`]);
  if (result.code !== 0 || !result.stdout.trim()) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function sanitizeHeaders(headers) {
  const out = {};
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (lower.includes('authorization') || lower.includes('token') || lower.includes('key')) continue;
    if (['x-ms-request-id', 'x-ms-correlation-request-id', 'x-ms-routing-request-id', 'location', 'azure-asyncoperation', 'retry-after', 'content-type'].includes(lower)) {
      out[key] = ['location', 'azure-asyncoperation'].includes(lower) ? sanitizeOperationUrl(value) : sanitize(value);
    }
  }
  return out;
}

const asyncTimeoutMs = Number(process.env.GLOBALSTACK_AZURE_ASYNC_TIMEOUT_MS ?? 20 * 60 * 1000);
const terminalStates = new Set(['succeeded', 'failed', 'canceled', 'cancelled']);

// Follows a 201 or 202 to its terminal state through Azure-AsyncOperation, Location, or the resource's
// provisioningState, so captures record eventual state and cleanup starts after provisioning ends.
// Long-lived parents stay in the shared resource group; the manifest lets guards ignore them and teardown remove them.
async function recordSharedParent(path) {
  const manifestPath = join(outRoot, 'shared-parents.json');
  const id = String(path).split('?')[0];
  const current = JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '[]'));
  if (current.some(item => item.toLowerCase() === id.toLowerCase())) return;
  await mkdir(outRoot, { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify([...current, id], null, 2)}\n`);
}

async function followAsyncOperation(response, resourcePath) {
  if (![200, 201, 202].includes(response.status)) return null;
  const asyncUrl = response.rawHeaders?.['azure-asyncoperation'], locationUrl = response.status === 202 ? response.rawHeaders?.location : null;
  // Some providers (Cosmos DB) answer 200 while provisioning continues; only follow when the operation is not done.
  const initialState = response.body?.properties?.provisioningState;
  if (response.status === 200 && !asyncUrl && (!initialState || terminalStates.has(String(initialState).toLowerCase()))) return null;
  const mode = asyncUrl ? 'azure-asyncoperation' : locationUrl ? 'location' : 'provisioning-state';
  const started = Date.now();
  let polls = 0, last = null;
  while (Date.now() - started < asyncTimeoutMs) {
    const wait = Number(last?.rawHeaders?.['retry-after'] ?? response.rawHeaders?.['retry-after']);
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(Number.isFinite(wait) ? wait * 1000 : 5000, 2000), 60000)));
    polls += 1;
    last = await azureRequest('GET', mode === 'azure-asyncoperation' ? asyncUrl : mode === 'location' ? locationUrl : resourcePath, null);
    const state = mode === 'azure-asyncoperation' ? last.body?.status
      : mode === 'location' ? (last.status === 202 ? null : last.status < 300 ? 'Succeeded' : 'Failed')
        : last.status === 404 ? 'Failed' : last.body?.properties?.provisioningState;
    // A resource without a provisioningState (a DNS zone) has nothing to follow.
    if (mode === 'provisioning-state' && last.status === 200 && state === undefined) return null;
    if (state && terminalStates.has(String(state).toLowerCase())) {
      const normalized = normalizeOperationIds(last.headers, last.body);
      return { mode, polls, elapsedMs: Date.now() - started, finalStatus: last.status, finalState: state, finalBody: normalized.body };
    }
  }
  return { mode, polls, elapsedMs: Date.now() - started, finalStatus: last?.status ?? null, finalState: 'TimedOut', finalBody: null };
}

function transientAzureRequestError(error) {
  const code = error?.cause?.code ?? error?.code ?? null;
  return ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(code);
}

const throttleRetries = Number(process.env.GLOBALSTACK_AZURE_THROTTLE_RETRIES ?? 6);

// Throttling is not Azure's answer to the request: wait for Retry-After (or back off) and send it again.
async function azureRequest(method, path, body) {
  for (let retry = 0; ; retry += 1) {
    let response = await azureRequestOnce(method, path, body);
    if (response.status === 401) { azureAccessToken = null; response = await azureRequestOnce(method, path, body); }
    if (response.status !== 429 || retry >= throttleRetries) return response;
    const after = Number(response.rawHeaders?.['retry-after']);
    const waitMs = Number.isFinite(after) && after > 0 ? Math.min(after, 300) * 1000 : Math.min(15000 * 2 ** retry, 240000);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
}

async function azureRequestOnce(method, path, body) {
  const token = await getAzureAccessToken();
  const targetUrl = String(path).startsWith('https://') ? String(path) : `https://management.azure.com${path}`;
  for (let attempt = 0; attempt < azureRequestAttempts; attempt += 1) {
    try {
      const response = await fetch(targetUrl, {
        method,
        signal: AbortSignal.timeout(azureRequestTimeoutMs),
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: body === undefined || body === null ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text.slice(0, 500);
      }
      return {
        status: response.status,
        ok: response.ok,
        body: sanitize(parsed),
        headers: sanitizeHeaders(response.headers),
        rawHeaders: Object.fromEntries(response.headers.entries()),
      };
    } catch (error) {
      if (attempt + 1 >= azureRequestAttempts || !transientAzureRequestError(error)) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, azureRequestRetryDelayMs * (attempt + 1)));
    }
  }
  throw new Error(`Azure request failed after ${azureRequestAttempts} attempts: ${method} ${targetUrl}`);
}

function requestPath(call, replacements, { omitApiVersion = false, apiVersionOverride = null, pathTemplateOverride = null } = {}) {
  const path = interpolate(pathTemplateOverride ?? call.pathTemplate, replacements);
  return omitApiVersion ? path : `${path}?api-version=${apiVersionOverride ?? call.apiVersion}`;
}

function responseErrorCode(response) {
  return response.body?.error?.code ?? response.body?.code ?? null;
}

function adjustAzureBody(call, variance, body) {
  if (call.resourceType === 'Microsoft.DBforMySQL/flexibleServers'
    && variance.id !== 'invalid-location'
    && body
    && typeof body === 'object'
    && 'location' in body) {
    return {
      ...body,
      location: mysqlSeedLocation,
    };
  }
  return body;
}

// PostgreSQL and MySQL flexible servers report only properties.state, which ends at Ready.
async function waitForResourceReady(requestFn, path, {
  readyStates = ['Succeeded', 'Ready'],
  attempts = Number(process.env.GLOBALSTACK_AZURE_PARENT_READY_ATTEMPTS ?? 30),
  delayMs = Number(process.env.GLOBALSTACK_AZURE_PARENT_READY_DELAY_MS ?? 5000),
} = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await requestFn('GET', path, null);
    const provisioningState = response.body?.properties?.provisioningState ?? response.body?.properties?.state ?? null;
    if (response.status >= 200 && response.status < 300 && (!provisioningState || readyStates.includes(provisioningState))) {
      return response;
    }
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw new Error(`Timed out waiting for Azure parent readiness: ${path}`);
}

async function waitForAsyncOperation(requestFn, response, {
  attempts = Number(process.env.GLOBALSTACK_AZURE_ASYNC_ATTEMPTS ?? 60),
  defaultDelayMs = Number(process.env.GLOBALSTACK_AZURE_ASYNC_DELAY_MS ?? 10000),
} = {}) {
  const asyncUrl = response.rawHeaders?.['azure-asyncoperation'] ?? response.rawHeaders?.location ?? null;
  if (!asyncUrl) return response;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const operation = await requestFn('GET', asyncUrl, null);
    const status = String(operation.body?.status ?? operation.body?.properties?.provisioningState ?? '').toLowerCase();
    if (status === 'succeeded' || (operation.status >= 200 && operation.status < 300 && operation.body === null)) {
      return operation;
    }
    if (status === 'failed' || status === 'canceled') {
      throw new Error(`Azure async operation failed: HTTP ${operation.status} ${JSON.stringify(operation.body)}`);
    }
    const retryAfter = Number(response.rawHeaders?.['retry-after'] ?? operation.rawHeaders?.['retry-after'] ?? defaultDelayMs / 1000);
    await new Promise(resolve => setTimeout(resolve, Math.max(1, retryAfter) * 1000));
  }
  throw new Error(`Timed out waiting for Azure async operation: ${asyncUrl}`);
}

async function seedParents(requestFn, call, variance, replacements) {
  if (call.resourceType === 'Microsoft.ContainerRegistry/registries/scopeMaps') {
    const registryPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.ContainerRegistry/registries/${replacements.registriesName}?api-version=2023-07-01`;
    await requestFn('PUT', registryPath, { location, sku: { name: 'Basic' }, properties: {} });
    return;
  }

  if (call.resourceType.startsWith('Microsoft.Network/dnsZones/')) {
    const zonePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Network/dnsZones/${replacements.dnsZonesName}?api-version=2018-05-01`;
    await requestFn('PUT', zonePath, { location: 'global', properties: {} });
    return;
  }

  if (call.resourceType.startsWith('Microsoft.Network/privateDnsZones/')) {
    const zonePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Network/privateDnsZones/${replacements.privateDnsZonesName}?api-version=2020-06-01`;
    await requestFn('PUT', zonePath, { location: 'global', properties: {} });
    if (call.resourceType === 'Microsoft.Network/privateDnsZones/virtualNetworkLinks') {
      const vnetPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Network/virtualNetworks/${replacements.virtualNetworksName}?api-version=2023-09-01`;
      await requestFn('PUT', vnetPath, {
        location,
        properties: {
          addressSpace: { addressPrefixes: ['10.62.0.0/16'] },
          subnets: [{ name: 'default', properties: { addressPrefix: '10.62.1.0/24' } }],
        },
      });
    }
    return;
  }

  if (call.resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/databases') {
    const serverPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${replacements.flexibleServersName}?api-version=2023-06-01-preview`;
    const createResponse = await requestFn('PUT', serverPath, {
      location: mysqlSeedLocation,
      sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: {
        administratorLogin: 'globalstack',
        administratorLoginPassword: 'Globalstack1!',
        version: '16',
        storage: { storageSizeGB: 32 },
      },
    });
    if (createResponse.status < 200 || createResponse.status >= 300) {
      throw new Error(`Failed to seed PostgreSQL flexible server parent: HTTP ${createResponse.status} ${JSON.stringify(createResponse.body)}`);
    }
    await waitForAsyncOperation(requestFn, createResponse);
    await waitForResourceReady(requestFn, serverPath);
    return;
  }

  if (call.resourceType === 'Microsoft.DBforMySQL/flexibleServers/databases') {
    const serverPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.DBforMySQL/flexibleServers/${replacements.flexibleServersName}?api-version=2023-12-30`;
    const createResponse = await requestFn('PUT', serverPath, {
      location,
      sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: {
        administratorLogin: 'globalstack',
        administratorLoginPassword: 'Globalstack1!',
        version: '8.0.21',
        storage: { storageSizeGB: 20 },
      },
    });
    if (createResponse.status < 200 || createResponse.status >= 300) {
      throw new Error(`Failed to seed MySQL flexible server parent: HTTP ${createResponse.status} ${JSON.stringify(createResponse.body)}`);
    }
    await waitForAsyncOperation(requestFn, createResponse);
    await waitForResourceReady(requestFn, serverPath);
    return;
  }

  if (call.resourceType === 'Microsoft.DocumentDB/databaseAccounts/tables' || call.resourceType === 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases') {
    const accountPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.DocumentDB/databaseAccounts/${replacements.databaseAccountsName}?api-version=2024-05-15`;
    await requestFn('PUT', accountPath, {
      location,
      kind: 'GlobalDocumentDB',
      properties: {
        ...(call.resourceType.endsWith('/tables') ? { capabilities: [{ name: 'EnableTable' }] } : {}),
        databaseAccountOfferType: 'Standard',
        locations: [{ locationName: location, failoverPriority: 0, isZoneRedundant: false }],
        consistencyPolicy: { defaultConsistencyLevel: 'Session' },
      },
    });
    return;
  }

  if (call.resourceType === 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers' || call.resourceType.startsWith('Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/')) {
    const accountPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.DocumentDB/databaseAccounts/${replacements.databaseAccountsName}?api-version=2024-05-15`;
    await requestFn('PUT', accountPath, {
      location,
      kind: 'GlobalDocumentDB',
      properties: {
        databaseAccountOfferType: 'Standard',
        locations: [{ locationName: location, failoverPriority: 0, isZoneRedundant: false }],
        consistencyPolicy: { defaultConsistencyLevel: 'Session' },
      },
    });
    const databasePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.DocumentDB/databaseAccounts/${replacements.databaseAccountsName}/sqlDatabases/${replacements.sqlDatabasesName}?api-version=2024-05-15`;
    await requestFn('PUT', databasePath, {
      properties: {
        resource: { id: replacements.sqlDatabasesName },
        options: { throughput: 400 },
      },
    });
    if (call.resourceType.startsWith('Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/')) {
      const id = replacements.containersName;
      await requestFn('PUT', databasePath.replace('?', `/containers/${id}?`), {
        properties: { resource: { id, partitionKey: { paths: ['/pk'], kind: 'Hash' } }, options: {} },
      });
    }
    return;
  }

  if (call.resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers'
    || call.resourceType === 'Microsoft.Storage/storageAccounts/queueServices/queues'
    || call.resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares'
    || call.resourceType === 'Microsoft.Storage/storageAccounts/tableServices/tables') {
    const storagePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Storage/storageAccounts/${replacements.storageAccountsName}?api-version=2023-01-01`;
    await requestFn('PUT', storagePath, {
      location,
      sku: { name: 'Standard_LRS' },
      kind: 'StorageV2',
      properties: { allowBlobPublicAccess: false },
    });
    return;
  }

  if (call.resourceType === 'Microsoft.KeyVault/vaults/secrets' || call.resourceType === 'Microsoft.KeyVault/vaults/keys') {
    const vaultPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.KeyVault/vaults/${replacements.vaultsName}?api-version=2023-07-01`;
    await requestFn('PUT', vaultPath, {
      location,
      properties: {
        tenantId,
        sku: { family: 'A', name: 'standard' },
        accessPolicies: [],
      },
    });
    return;
  }

  if (call.resourceType === 'Microsoft.Web/sites') {
    const serverFarmPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Web/serverfarms/${replacements.serverfarmsName}?api-version=2023-12-01`;
    await requestFn('PUT', serverFarmPath, {
      location,
      sku: { name: 'Y1', tier: 'Dynamic' },
      properties: { reserved: false },
      kind: 'functionapp',
    });
    return;
  }

  if (call.resourceType === 'Microsoft.App/containerApps') {
    const environmentPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.App/managedEnvironments/${replacements.managedEnvironmentsName}?api-version=2023-05-01`;
    await requestFn('PUT', environmentPath, {
      location,
      properties: {
        zoneRedundant: false,
      },
    });
    return;
  }

  if (call.resourceType === 'Microsoft.Network/privateEndpoints') {
    const vnetPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Network/virtualNetworks/${replacements.virtualNetworksName}?api-version=2023-09-01`;
    await requestFn('PUT', vnetPath, {
      location,
      properties: {
        addressSpace: { addressPrefixes: ['10.52.0.0/16'] },
        subnets: [{ name: 'default', properties: { addressPrefix: '10.52.1.0/24' } }],
      },
    });
    const storagePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.Storage/storageAccounts/${replacements.storageAccountsName}?api-version=2023-01-01`;
    await requestFn('PUT', storagePath, {
      location,
      sku: { name: 'Standard_LRS' },
      kind: 'StorageV2',
      properties: { allowBlobPublicAccess: false },
    });
    return;
  }

  const rule = call.resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules';
  if (rule || call.resourceType === 'Microsoft.ServiceBus/namespaces/queues'
    || call.resourceType === 'Microsoft.ServiceBus/namespaces/topics'
    || call.resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions') {
    const namespacePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.ServiceBus/namespaces/${replacements.namespacesName}?api-version=2021-11-01`;
    const namespaceResponse = await requestFn('PUT', namespacePath, {
      location,
      sku: { name: 'Standard', tier: 'Standard' },
      properties: {},
    });
    if (namespaceResponse.status < 200 || namespaceResponse.status >= 300) return;
    if (rule || call.resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions') {
      const topicPath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.ServiceBus/namespaces/${replacements.namespacesName}/topics/${replacements.topicsName}`;
      await requestFn('PUT', `${topicPath}?api-version=2021-11-01`, { properties: {} });
      if (rule) await requestFn('PUT', `${topicPath}/subscriptions/${replacements.subscriptionsName}?api-version=2021-11-01`, { properties: {} });
    }
    return;
  }

  if (call.resourceType === 'Microsoft.EventHub/namespaces/eventhubs') {
    const namespacePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.EventHub/namespaces/${replacements.namespacesName}?api-version=2024-01-01`;
    await requestFn('PUT', namespacePath, {
      location,
      sku: { name: 'Standard', tier: 'Standard', capacity: 1 },
      properties: {},
    });
    return;
  }

  if (call.resourceType === 'Microsoft.ApiManagement/service/apis') {
    const servicePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.ApiManagement/service/${replacements.serviceName}?api-version=2023-05-01-preview`;
    await requestFn('PUT', servicePath, {
      location,
      sku: { name: 'Developer', capacity: 1 },
      properties: {
        publisherEmail: 'platform@example.com',
        publisherName: 'GlobalStack Platform',
      },
    });
    return;
  }

  if (call.resourceType === 'Microsoft.DataMigration/services/projects') {
    const servicePath = `/subscriptions/${subscriptionId}/resourceGroups/${replacements.resourceGroupName}/providers/Microsoft.DataMigration/services/${replacements.serviceName}?api-version=2022-03-30-preview`;
    await requestFn('PUT', servicePath, {
      location,
      sku: { name: 'Standard_1vCore' },
      properties: { publicNetworkAccess: 'Enabled' },
    });
  }
}

async function classifyLocal(call, variance, response) {
  const expectations = await loadLocalExpectationMap();
  const expectation = expectations.get(fixtureIdFor(call, variance));
  if (expectation && response.status === expectation.expected.status && responseErrorCode(response) === expectation.expected.errorCode) {
    return 'pass';
  }
  if (variance.id === 'valid-minimal') return response.status >= 200 && response.status < 300 ? 'pass' : 'local-gap-needs-azure-capture';
  if (variance.id === 'missing-api-version') return response.status === 400 ? 'pass' : 'fail';
  return response.status >= 200 && response.status < 300 ? 'local-gap-needs-azure-capture' : 'local-rejected-unvalidated';
}

async function runLocalCase(baseUrl, call, variance) {
  const replacements = valuesFor(call, variance.id);
  const resourceGroupPath = `/subscriptions/${subscriptionId}/resourcegroups/${replacements.resourceGroupName}?api-version=2021-04-01`;
  await httpJson(baseUrl, 'PUT', resourceGroupPath, { location, tags: { purpose: 'globalstack-conformance' } });
  await seedParents((method, path, body) => httpJson(baseUrl, method, path, body), call, variance, replacements);

  const body = interpolate(variance.body, replacements);
  const path = requestPath(call, replacements, {
    omitApiVersion: variance.omitApiVersion,
    apiVersionOverride: variance.apiVersionOverride,
    pathTemplateOverride: variance.pathTemplateOverride,
  });
  const response = await httpJson(baseUrl, call.method, path, body);
  const classification = await classifyLocal(call, variance, response);
  return {
    callId: call.id,
    capabilityId: call.capabilityId,
    tier: call.tier,
    resourceType: call.resourceType,
    operation: call.operation,
    varianceId: variance.id,
    target: 'local',
    status: response.status,
    classification,
    ok: classification !== 'fail',
    requiresRealAzure: variance.requiresRealAzure,
    responseBody: sanitize(response.body),
  };
}

async function runAzureCase(call, variance) {
  if (process.env.GLOBALSTACK_REAL_AZURE_CONFORMANCE !== '1') {
    throw new Error('Real Azure conformance is disabled. Set GLOBALSTACK_REAL_AZURE_CONFORMANCE=1 to execute Azure calls.');
  }
  if (!runAllAzure && !caseFilter) {
    throw new Error('Real Azure conformance requires --case=<variance-id> or --all so calls are intentionally scoped.');
  }
  const replacements = valuesFor(call, variance.id, azureCaptureSalt);
  if (sharedResourceGroup) {
    // Parents in the resource path get stable names per capability, so one parent serves every case and run.
    // A table account has the EnableTable capability, so it is not the one of the SQL databases.
    const parents = call.resourceType === 'Microsoft.DocumentDB/databaseAccounts/tables' ? 'shared-table-parents' : 'shared-parents';
    const stable = valuesFor({ capabilityId: call.capabilityId, resourceType: parents }, 'shared', 'stable');
    const placeholders = [...call.pathTemplate.matchAll(/\{([^}]+)\}/g)].map(match => match[1])
      .filter(key => !['subscriptionId', 'resourceGroupName'].includes(key));
    for (const key of placeholders.slice(0, -1)) if (stable[key] !== undefined) replacements[key] = stable[key];
    for (const [key, value] of Object.entries(replacements)) {
      if (typeof value === 'string') replacements[key] = value.replaceAll(`/resourceGroups/${replacements.resourceGroupName}/`, `/resourceGroups/${sharedResourceGroup}/`);
    }
    replacements.resourceGroupName = sharedResourceGroup;
  }
  const fixtureId = fixtureIdFor(call, variance);
  const rgPath = `/subscriptions/${subscriptionId}/resourcegroups/${replacements.resourceGroupName}?api-version=2021-04-01`;
  const inventory = {
    resourceGroupName: replacements.resourceGroupName,
    resourceGroupPath: rgPath,
    trackedResourcePath: requestPath(call, replacements, {
      omitApiVersion: variance.omitApiVersion,
      apiVersionOverride: variance.apiVersionOverride,
      pathTemplateOverride: variance.pathTemplateOverride,
    }),
    cleanup: {
      attempted: false,
      verifiedDeleted: false,
      status: null,
      verificationStatus: null,
    },
  };
  if (casePauseMs > 0) await new Promise(resolve => setTimeout(resolve, casePauseMs));
  let rgCreate;
  if (sharedResourceGroup) {
    sharedGroupReady ??= azureRequest('PUT', rgPath, { location, tags: { purpose: 'globalstack-conformance', retention: 'long-lived' } });
    rgCreate = await sharedGroupReady;
  } else {
    rgCreate = await azureRequest('PUT', rgPath, { location, tags: { purpose: 'globalstack-conformance', ttl: 'ephemeral' } });
  }
  if (rgCreate.status < 200 || rgCreate.status >= 300) {
    if (sharedResourceGroup) sharedGroupReady = null;
    throw new Error(`Azure resource group bootstrap failed for ${fixtureId}: HTTP ${rgCreate.status} ${JSON.stringify(rgCreate.body)}`);
  }
  const created = [];
  // Parent seeding steps, kept in the fixture so a local replay can rebuild the state Azure saw.
  const setup = [];
  const trackedBase = requestPath(call, replacements, {}).split('?')[0].toLowerCase();
  const isParent = path => sharedResourceGroup && trackedBase.startsWith(`${String(path).split('?')[0].toLowerCase()}/`);
  const recordingRequest = async (method, path, body) => {
    if (method === 'PUT') setup.push({ method, path: String(path).replace(subscriptionId, '<subscription-id>'), body: sanitize(body) });
    // A long-lived parent that already exists and has provisioned is reused as is.
    if (method === 'PUT' && isParent(path)) {
      const existing = await azureRequest('GET', path, null);
      const state = existing.body?.properties?.provisioningState;
      if (existing.status === 200 && (!state || String(state).toLowerCase() === 'succeeded')) { await recordSharedParent(path); return existing; }
    }
    const result = await azureRequest(method, path, body);
    if (method === 'PUT' && result.status >= 200 && result.status < 300) {
      if (isParent(path)) {
        await followAsyncOperation(result, path);
        await recordSharedParent(path);
      } else created.push(path);
    }
    return result;
  };
  await seedParents(recordingRequest, call, variance, replacements);
  const send = () => azureRequest(call.method, inventory.trackedResourcePath, adjustAzureBody(call, variance, interpolate(variance.body, replacements)));
  // A parent that ARM reports as provisioned can still be settling in the service; that answer is not the case's result.
  const settling = result => [400, 409].includes(result.status)
    && /in the process of being (created|updated|provisioned)|is being (created|provisioned|updated)|operation is in progress|still being provisioned/i.test(JSON.stringify(result.body ?? ''));
  let response = await send();
  for (let attempt = 0; settling(response) && attempt < 40; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 30000));
    response = await send();
  }
  const asyncOperation = call.method === 'PUT' ? await followAsyncOperation(response, requestPath(call, replacements, {})) : null;
  if (sharedResourceGroup) {
    if (call.method === 'PUT' && response.status >= 200 && response.status < 300) created.push(inventory.trackedResourcePath);
    // Children before parents; each deletion is verified by a 404 read.
    const results = [];
    for (const path of [...new Set(created)].reverse()) {
      // A resource Azure is still provisioning or updating refuses deletion with 409 or 412, and deletes can fail
      // transiently with 5xx; wait and retry.
      let deleted = await azureRequest('DELETE', path, null);
      for (let attempt = 0; ([409, 412].includes(deleted.status) || deleted.status >= 500) && attempt < 40; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 30000));
        deleted = await azureRequest('DELETE', path, null);
      }
      let gone = deleted.status === 404;
      for (let attempt = 0; !gone && attempt < cleanupVerifyAttempts; attempt += 1) {
        gone = (await azureRequest('GET', path, null)).status === 404;
        if (!gone) await new Promise(resolve => setTimeout(resolve, cleanupVerifyDelayMs));
      }
      results.push({ path, status: deleted.status, gone });
    }
    // Verify absence with the normal API version, not a variance's deliberately broken path.
    const tracked = results.length ? null : await azureRequest('GET', requestPath(call, replacements, {}), null);
    inventory.cleanup.attempted = true;
    inventory.cleanup.status = results.map(item => item.status);
    inventory.cleanup.verificationStatus = tracked ? tracked.status : 404;
    // A case that created nothing has nothing to clean up, whatever its verification read returns (scope-based
    // extension resources answer 400 rather than 404 when their target is absent).
    // Reads, lists and deletes never create the resource, so a successful answer from them is not a leftover.
    const nothingCreated = !results.length && (call.method !== 'PUT' || !(response.status >= 200 && response.status < 300));
    inventory.cleanup.verifiedDeleted = results.every(item => item.gone) && (!tracked || tracked.status === 404 || nothingCreated);
    inventory.cleanup.deletedResources = results.length;
  } else {
    const deleteResponse = await azureRequest('DELETE', rgPath, null);
    inventory.cleanup.attempted = true;
    inventory.cleanup.status = deleteResponse.status;
    for (let attempt = 0; attempt < cleanupVerifyAttempts; attempt += 1) {
      const verify = await azureRequest('GET', rgPath, null);
      inventory.cleanup.verificationStatus = verify.status;
      if (verify.status === 404) {
        inventory.cleanup.verifiedDeleted = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, cleanupVerifyDelayMs));
    }
  }
  const result = {
    fixtureId,
    callId: call.id,
    capabilityId: call.capabilityId,
    tier: call.tier,
    resourceType: call.resourceType,
    operation: call.operation,
    varianceId: variance.id,
    target: 'azure',
    status: response.status,
    classification: 'captured-real-azure',
    ok: inventory.cleanup.verifiedDeleted,
    requiresRealAzure: variance.requiresRealAzure,
    resourceGroupCreate: {
      status: rgCreate.status,
      body: rgCreate.body,
      headers: rgCreate.headers,
    },
    inventory,
    requestPath: inventory.trackedResourcePath,
    asyncOperation,
    setup,
    responseBody: response.body,
    responseHeaders: response.headers,
  };
  await writeAzureFixture(result, call, variance);
  return result;
}

async function writeAzureFixture(result, call, variance) {
  await mkdir(fixtureRoot, { recursive: true });
  const fixturePath = join(fixtureRoot, `${result.fixtureId}.json`);
  const existingFixture = await loadExistingFixture(fixturePath);
  const fixture = {
    id: result.fixtureId,
    capturedAt: new Date().toISOString(),
    target: 'azure',
    location,
    subscriptionId: '<subscription-id>',
    tenantId: '<tenant-id>',
    capabilityId: call.capabilityId,
    tier: call.tier,
    resourceType: call.resourceType,
    operation: call.operation,
    varianceId: variance.id,
    request: {
      method: call.method,
      path: result.requestPath.replace(subscriptionId, '<subscription-id>'),
      body: sanitize(variance.body),
      apiVersionOverride: variance.apiVersionOverride ?? null,
    },
    response: {
      status: result.status,
      ...normalizeOperationIds(sanitize(result.responseHeaders), sanitize(result.responseBody)),
    },
    ...(result.asyncOperation ? { asyncOperation: result.asyncOperation } : {}),
    ...(result.setup?.length ? { setup: result.setup } : {}),
    cleanup: {
      resourceGroupName: result.inventory.resourceGroupName,
      deleteStatus: result.inventory.cleanup.status,
      verificationStatus: result.inventory.cleanup.verificationStatus,
      verifiedDeleted: result.inventory.cleanup.verifiedDeleted,
    },
    globalstack: {
      ...(existingFixture?.globalstack ?? {}),
      normalizedIntoLocalConformance: false,
    },
  };
  await writeFile(fixturePath, `${neutralizeCaptureText(JSON.stringify(fixture, null, 2))}\n`);
}

function selectedCreateCalls(catalog) {
  let calls = catalog.calls.filter(call => operationFilter ? call.operation === operationFilter : call.operation === 'CreateOrUpdate');
  if (capabilityFilter) calls = calls.filter(call => call.capabilityId === capabilityFilter);
  if (resourceTypeFilter) calls = calls.filter(call => call.resourceType.toLowerCase() === resourceTypeFilter.toLowerCase());
  if (limit > 0) calls = calls.slice(0, limit);
  return calls;
}

function selectedVariances(call) {
  let variances = call.varianceCases.length > 0 ? call.varianceCases : [{
    id: call.operation === 'ListByResourceGroup' ? 'empty-list' : 'not-found',
    description: `${call.operation} against an existing ephemeral resource group without precreating the target resource.`,
    body: null,
    expectedAzure: 'Capture provider-specific not-found, empty-list, or provider-registration behavior.',
    localAssertion: 'record-gap-until-real-azure-captured',
    requiresRealAzure: false,
  }];
  if (caseFilter) variances = variances.filter(variance => variance.id === caseFilter);
  if (target === 'local') return variances;
  return variances.filter(variance => runAllAzure || !variance.requiresRealAzure || variance.id === caseFilter);
}

function markdown(report) {
  const lines = [
    '# Azure API Conformance Report',
    '',
    `Target: ${report.target}`,
    `Status: ${report.ok ? 'pass' : 'fail'}`,
    `Generated: ${report.generatedAt}`,
    `Cases: ${report.results.length}`,
    '',
    '| Capability | Resource Type | Variance | Status | Classification |',
    '|---|---|---|---|---|',
  ];
  for (const result of report.results) {
    lines.push(`| ${result.capabilityId} | ${result.resourceType} | ${result.varianceId} | ${result.status} | ${result.classification} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

await mkdir(outRoot, { recursive: true });
if (target === 'azure' && (subscriptionId === emptyGuid || tenantId === emptyGuid)) {
  const account = await getAzureAccountContext();
  subscriptionId = subscriptionId === emptyGuid ? account.id ?? emptyGuid : subscriptionId;
  tenantId = tenantId === emptyGuid ? account.tenantId ?? emptyGuid : tenantId;
  if (subscriptionId === emptyGuid || tenantId === emptyGuid) {
    throw new Error('Real Azure conformance requires an active Azure CLI account with subscription and tenant context.');
  }
}
const catalog = buildAzureLiveApiCatalog();
const calls = selectedCreateCalls(catalog);
const results = [];

if (target === 'local') {
  await withLocalArm(async (baseUrl) => {
    for (const call of calls) {
      for (const variance of selectedVariances(call)) {
        results.push(await runLocalCase(baseUrl, call, variance));
      }
    }
  });
} else if (target === 'azure') {
  for (const call of calls) {
    for (const variance of selectedVariances(call)) {
      results.push(await runAzureCase(call, variance));
    }
  }
} else {
  throw new Error(`Unsupported target: ${target}`);
}

const report = {
  generatedAt: new Date().toISOString(),
  target,
  catalogCallCount: catalog._meta.callCount,
  selectedCreateCallCount: calls.length,
  filters: {
    capability: capabilityFilter ?? null,
    resourceType: resourceTypeFilter ?? null,
    operation: operationFilter ?? null,
    case: caseFilter ?? null,
    all: runAllAzure,
  },
  ok: results.every(result => result.ok),
  results,
};

await writeFile(join(outRoot, `azure-api-conformance-${target}.json`), `${JSON.stringify(report, null, 2)}\n`);
await writeFile(join(outRoot, `azure-api-conformance-${target}.md`), markdown(report));

console.log(`Azure API conformance ${target}: ${report.ok ? 'passed' : 'failed'} (${results.length} cases).`);
if (!report.ok) process.exit(1);
