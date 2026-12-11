// Client workload of the sandbox profile check. sandbox-profile.mjs pipes this file to `node` in a second
// container, so it uses only Node.js built-ins. It prints one JSON object per step on standard output.
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';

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

function send({ port, method = 'GET', path, host, headers = {}, body }) {
  const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: emulator, port, method, path, timeout: 10000,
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

async function blob(method, path, accountKey, { body, headers = {} } = {}) {
  const payload = body === undefined ? null : Buffer.from(body);
  const signed = { 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2023-11-03', ...headers };
  const authorization = sharedKey({ method, path, headers: signed, contentLength: payload?.length ?? 0, accountName: account, accountKey });
  return send({ port: 10000, method, path, host: `${account}.blob.core.windows.net`, headers: { ...signed, authorization }, body: payload ?? undefined });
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
      console.log(JSON.stringify({ step: name, ok: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }));
    } catch (error) {
      failed = true;
      console.log(JSON.stringify({ step: name, ok: false, ms: Date.now() - started, detail: String(error.message ?? error).slice(0, 300) }));
    }
  }
  process.exitCode = failed ? 1 : 0;
}
