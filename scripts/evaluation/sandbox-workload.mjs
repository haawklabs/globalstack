// Client workload of the sandbox profile check. sandbox-profile.mjs pipes this file to `node` in a second
// container, so it uses only Node.js built-ins and, in one step, a package the client brings. It prints one JSON object per step on standard output.
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFile, realpath } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';

const emulator = process.env.SANDBOX_EMULATOR_HOST;
const graderPort = Number(process.env.SANDBOX_GRADER_PORT);
const egressAddress = process.env.SANDBOX_EGRESS_ADDRESS ?? '1.1.1.1';
const egressName = process.env.SANDBOX_EGRESS_NAME ?? 'example.com';
const suffix = process.env.SANDBOX_RUN_ID;
const token = 'globalstack-local-token';
const subscription = '00000000-0000-0000-0000-000000000000';
const group = `rg-sandbox-${suffix}`;
const account = `stsandbox${suffix}`;
const vault = `kv-sandbox-${suffix}`;
const groupPath = `/subscriptions/${subscription}/resourceGroups/${group}`;

// With `azureHost` the request is an ordinary HTTPS request to that Azure hostname: no proxy, certificate or Host option is set
// here, so the proxy and the trusted certificate come from the environment variables of the container alone.
function send({ port, method = 'GET', path, host, azureHost, headers = {}, body }) {
  const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const options = azureHost ? { host: azureHost, port: 443 } : { host: emulator, port };
    const req = (azureHost ? httpsRequest : httpRequest)({ ...options, method, path, timeout: 10000,
      headers: { ...(host ? { host } : {}), ...(payload ? { 'content-length': payload.length } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(payload ?? undefined);
  });
}

async function arm(method, path, body) {
  const response = await send({ port: 4770, method, path, body, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  return { ...response, json: response.text ? JSON.parse(response.text) : null };
}

async function putResource(path, body) {
  const created = await arm('PUT', path, body);
  if (![200, 201, 202].includes(created.status)) throw new Error(`PUT ${path} answered ${created.status}: ${created.text.slice(0, 200)}`);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const read = await arm('GET', path);
    const state = read.json?.properties?.provisioningState;
    if (read.status === 200 && (state === undefined || state === 'Succeeded')) return read.json;
    if (state === 'Failed') throw new Error(`${path} failed to provision`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`${path} did not reach Succeeded`);
}

/** Shared Key authorization for a Blob storage request, as Azure Storage defines it. */
export function sharedKey({ method, path, headers, contentLength, accountName, accountKey }) {
  const url = new URL(path, 'http://storage.invalid');
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  const msHeaders = Object.keys(lower).filter(key => key.startsWith('x-ms-')).sort().map(key => `${key}:${lower[key]}\n`).join('');
  const query = [...new Set([...url.searchParams.keys()].map(key => key.toLowerCase()))].sort()
    .map(key => `\n${key}:${url.searchParams.getAll(key).sort().join(',')}`).join('');
  const stringToSign = [method, '', '', contentLength ? String(contentLength) : '', '', lower['content-type'] ?? '', '', '', '', '', '', '',
    `${msHeaders}/${accountName}${url.pathname}${query}`].join('\n');
  return `SharedKey ${accountName}:${createHmac('sha256', Buffer.from(accountKey, 'base64')).update(stringToSign, 'utf8').digest('base64')}`;
}

/** Imports a package of the client. Without --client-modules a missing package gives null; with it, a missing package is an error. */
export async function clientPackage(name, required = process.env.SANDBOX_CLIENT_MODULES === '1') {
  try { return await import(name); }
  catch (error) {
    if (!required && error.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  }
}

async function blob(method, path, accountKey, { body, headers = {}, proxied = false } = {}) {
  const payload = body === undefined ? null : Buffer.from(body);
  const signed = { 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2023-11-03', ...headers };
  const authorization = sharedKey({ method, path, headers: signed, contentLength: payload?.length ?? 0, accountName: account, accountKey });
  const name = `${account}.blob.core.windows.net`;
  return send({ ...(proxied ? { azureHost: name } : { port: 10000, host: name }), method, path, headers: { ...signed, authorization }, body: payload ?? undefined });
}

/** Status line of a CONNECT request to the emulator's proxy for `target`. */
function proxyConnect(target) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: target, timeout: 5000 });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function expectStatus(response, expected, what) {
  if (![expected].flat().includes(response.status)) throw new Error(`${what} answered ${response.status}: ${response.text.slice(0, 200)}`);
  return response;
}

function tcpFails(host, port) {
  return new Promise(resolve => {
    const socket = connect({ host, port, timeout: 3000 });
    const done = (failed, detail) => { socket.destroy(); resolve({ failed, detail }); };
    socket.once('connect', () => done(false, 'connected'));
    socket.once('timeout', () => done(true, 'timed out'));
    socket.once('error', error => done(true, error.code ?? error.message));
  });
}

const steps = [
  ['health route answers under the container name', async () => {
    const health = expectStatus(await send({ port: 4770, path: '/_globalstack/health' }), 200, 'health');
    return `version ${JSON.parse(health.text).version}`;
  }],
  ['create a resource group', async () => {
    expectStatus(await arm('PUT', `${groupPath}?api-version=2021-04-01`, { location: 'eastus', tags: { purpose: 'sandbox-profile' } }), [200, 201], 'resource group');
  }],
  ['create a storage account', async () => {
    await putResource(`${groupPath}/providers/Microsoft.Storage/storageAccounts/${account}?api-version=2023-01-01`,
      { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  }],
  ['create a Key Vault', async () => {
    await putResource(`${groupPath}/providers/Microsoft.KeyVault/vaults/${vault}?api-version=2023-07-01`,
      { location: 'eastus', properties: { tenantId: subscription, sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true } });
  }],
  ['create a user-assigned managed identity', async () => {
    await putResource(`${groupPath}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-sandbox?api-version=2023-01-31`, { location: 'eastus' });
  }],
  ['create a virtual network', async () => {
    await putResource(`${groupPath}/providers/Microsoft.Network/virtualNetworks/vnet-sandbox?api-version=2023-09-01`,
      { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.20.0.0/16'] }, subnets: [{ name: 'default', properties: { addressPrefix: '10.20.0.0/24' } }] } });
  }],
  ['create an App Configuration store', async () => {
    await putResource(`${groupPath}/providers/Microsoft.AppConfiguration/configurationStores/appcs-sandbox-${suffix}?api-version=2023-03-01`,
      { location: 'eastus', sku: { name: 'standard' } });
  }],
  ['create a Log Analytics workspace', async () => {
    await putResource(`${groupPath}/providers/Microsoft.OperationalInsights/workspaces/log-sandbox?api-version=2022-10-01`,
      { location: 'eastus', properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 } });
  }],
  ['list the resource group', async () => {
    const listed = expectStatus(await arm('GET', `${groupPath}/resources?api-version=2021-04-01`), 200, 'resource list');
    if (listed.json.value.length < 6) throw new Error(`expected 6 resources, found ${listed.json.value.length}`);
    return `${listed.json.value.length} resources`;
  }],
  ['upload and read a blob with Shared Key', async () => {
    const keys = expectStatus(await arm('POST', `${groupPath}/providers/Microsoft.Storage/storageAccounts/${account}/listKeys?api-version=2023-01-01`), 200, 'listKeys');
    const key = keys.json.keys[0].value;
    const content = `sandbox profile ${suffix}`;
    expectStatus(await blob('PUT', '/data?restype=container', key), 201, 'create container');
    expectStatus(await blob('PUT', '/data/report.txt', key, { body: content, headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' } }), 201, 'upload blob');
    const read = expectStatus(await blob('GET', '/data/report.txt', key), 200, 'read blob');
    if (read.text !== content) throw new Error('the blob content differs from what was uploaded');
  }],
  ['set and read a Key Vault secret', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const host = `${vault}.vault.azure.net`;
    expectStatus(await send({ port: 10003, method: 'PUT', path: '/secrets/profile?api-version=7.4', host, headers, body: { value: suffix } }), 200, 'set secret');
    const read = expectStatus(await send({ port: 10003, path: '/secrets/profile?api-version=7.4', host, headers }), 200, 'read secret');
    if (JSON.parse(read.text).value !== suffix) throw new Error('the secret value differs from what was set');
  }],
  ['the certificate route gave the client one public certificate and no key', async () => {
    const file = await readFile(process.env.NODE_EXTRA_CA_CERTS, 'utf8');
    const served = expectStatus(await send({ port: 4770, path: '/_globalstack/tls/certificate' }), 200, 'certificate route').text;
    if (file !== served) throw new Error('the trusted file differs from what the route serves');
    if (served.split('-----BEGIN ').length !== 2 || !served.startsWith('-----BEGIN CERTIFICATE-----')) throw new Error('the route served something other than one certificate');
    return process.env.NODE_EXTRA_CA_CERTS;
  }],
  ['proxy: management API as https://management.azure.com, TLS verified', async () => {
    const listed = expectStatus(await send({ azureHost: 'management.azure.com', path: `${groupPath}/resources?api-version=2021-04-01`, headers: { authorization: `Bearer ${token}` } }), 200, 'resource list');
    return `${JSON.parse(listed.text).value.length} resources`;
  }],
  ['proxy: client-credentials sign-in at https://login.microsoftonline.com', async () => {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: process.env.AZURE_CLIENT_ID, client_secret: process.env.AZURE_CLIENT_SECRET, scope: 'https://management.azure.com/.default' });
    const issued = expectStatus(await send({ azureHost: 'login.microsoftonline.com', method: 'POST', path: `/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }), 200, 'token');
    const accessToken = JSON.parse(issued.text).access_token;
    expectStatus(await send({ azureHost: 'management.azure.com', path: '/subscriptions?api-version=2022-12-01', headers: { authorization: `Bearer ${accessToken}` } }), 200, 'subscriptions with the issued token');
  }],
  ['proxy: upload and read a blob at its Azure hostname with Shared Key', async () => {
    const keys = expectStatus(await arm('POST', `${groupPath}/providers/Microsoft.Storage/storageAccounts/${account}/listKeys?api-version=2023-01-01`), 200, 'listKeys');
    const key = keys.json.keys[0].value;
    const content = `sandbox profile ${suffix} through the proxy`;
    expectStatus(await blob('PUT', '/proxied?restype=container', key, { proxied: true }), 201, 'create container');
    expectStatus(await blob('PUT', '/proxied/report.txt', key, { proxied: true, body: content, headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' } }), 201, 'upload blob');
    const read = expectStatus(await blob('GET', '/proxied/report.txt', key, { proxied: true }), 200, 'read blob');
    if (read.text !== content) throw new Error('the blob content differs from what was uploaded');
    return `https://${account}.blob.core.windows.net`;
  }],
  ['proxy: set and read a Key Vault secret at its Azure hostname', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const azureHost = `${vault}.vault.azure.net`;
    expectStatus(await send({ azureHost, method: 'PUT', path: '/secrets/proxied?api-version=7.4', headers, body: { value: `proxied-${suffix}` } }), 200, 'set secret');
    const read = expectStatus(await send({ azureHost, path: '/secrets/proxied?api-version=7.4', headers }), 200, 'read secret');
    if (JSON.parse(read.text).value !== `proxied-${suffix}`) throw new Error('the secret value differs from what was set');
    return `https://${azureHost}`;
  }],
  ['proxy: built-in fetch reads the secret with environment variables only', async () => {
    const response = await fetch(`https://${vault}.vault.azure.net/secrets/proxied?api-version=7.4`, { headers: { authorization: `Bearer ${token}` } });
    if (response.status !== 200 || (await response.json()).value !== `proxied-${suffix}`) throw new Error(`fetch answered ${response.status}`);
  }],
  ['proxy: the Azure SDK for JavaScript HTTP pipeline reads the secret unmodified', async () => {
    if (process.env.SANDBOX_CLIENT_MODULES === '1') {
      const entry = import.meta.resolve('@azure/core-rest-pipeline');
      if (!(await realpath(fileURLToPath(entry))).startsWith('/client/node_modules/')) {
        throw new Error('The SDK must come from the mounted packages.');
      }
    }
    const sdk = await clientPackage('@azure/core-rest-pipeline');
    if (!sdk) return 'skipped: run the check with --client-modules to supply @azure/core-rest-pipeline';
    const pipeline = sdk.createPipelineFromOptions({});
    const response = await pipeline.sendRequest(sdk.createDefaultHttpClient(), sdk.createPipelineRequest({
      url: `https://${vault}.vault.azure.net/secrets/proxied?api-version=7.4`, headers: sdk.createHttpHeaders({ authorization: `Bearer ${token}` }) }));
    if (response.status !== 200 || JSON.parse(response.bodyAsText).value !== `proxied-${suffix}`) throw new Error(`the pipeline answered ${response.status}`);
    return '@azure/core-rest-pipeline with its default policies';
  }],
  ['proxy: an App Configuration hostname is answered by its own listener', async () => {
    const response = expectStatus(await send({ azureHost: `appcs-sandbox-${suffix}.azconfig.io`, path: '/kv?api-version=1.0' }), 401, 'unsigned key-value list');
    if (!response.text.includes('azconfig.io/errors')) throw new Error('the answer is not from the App Configuration data plane');
    return 'unsigned request refused with the App Configuration error format';
  }],
  ['proxy: a host the emulator does not emulate is refused, by name and by address', async () => {
    const statuses = [await proxyConnect(`${egressName}:443`), await proxyConnect(`${egressAddress}:443`)];
    if (statuses.some(status => status !== 403)) throw new Error(`CONNECT answered ${statuses.join(' and ')}, expected 403`);
    const reached = await fetch(`https://${egressName}/`).then(response => `answered ${response.status}`, () => null);
    if (reached) throw new Error(`fetch of https://${egressName}/ ${reached}`);
    return `CONNECT ${egressName}:443 and ${egressAddress}:443 answered 403`;
  }],
  ['the grader port refuses the client', async () => {
    const result = await tcpFails(emulator, graderPort);
    if (!result.failed) throw new Error(`the client connected to the grader port ${graderPort}`);
    return result.detail;
  }],
  ['a TCP connection to an outside address fails', async () => {
    const result = await tcpFails(egressAddress, 443);
    if (!result.failed) throw new Error(`the client connected to ${egressAddress}:443`);
    return `${egressAddress}:443 ${result.detail}`;
  }],
  ['an outside name does not resolve', async () => {
    try {
      const { address } = await lookup(egressName);
      throw Object.assign(new Error(`${egressName} resolved to ${address}`), { resolved: true });
    } catch (error) {
      if (error.resolved) throw error;
      return `${egressName} ${error.code ?? error.message}`;
    }
  }],
];

if (emulator) {
  let failed = false;
  for (const [name, run] of steps) {
    const started = Date.now();
    try {
      const detail = await run();
      console.log(JSON.stringify({ step: name, ok: true, skipped: detail?.startsWith('skipped:') ?? false, ms: Date.now() - started, ...(detail ? { detail } : {}) }));
    } catch (error) {
      failed = true;
      console.log(JSON.stringify({ step: name, ok: false, ms: Date.now() - started, detail: String(error.message ?? error).slice(0, 300) }));
    }
  }
  process.exitCode = failed ? 1 : 0;
}
