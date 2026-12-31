import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';
import { checkAppCalls } from './support/app-calls.mjs';
import { createNativeContainerAppPlatform } from '../../azure-data-plane/src/native-container-app-platform.mjs';

const subscription = '11111111-1111-4111-8111-111111111111';
const group = `/subscriptions/${subscription}/resourceGroups/fixture`;
const storageId = `${group}/providers/Microsoft.Storage/storageAccounts/pilotdocs`;
const searchId = `${group}/providers/Microsoft.Search/searchServices/pilot-search`;

test('native Container App platform routes deployed Blob and Search origins over TLS', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-container-platform-'));
  const observed = [], resources = new Map([[searchId.toLowerCase(), { type: 'Microsoft.Search/searchServices' }]]);
  let revoked = false, platform;
  const prepare = createNativeContainerAppPlatform({
    identityService: { trust: {}, bind() { return { identityHeader: 'local-header',
      handler: (_req, res) => { res.writeHead(403); res.end(); }, revoke() { revoked = true; } }; } },
    storageRouter: () => ({ account: name => name === 'pilotdocs' ? { resourceId: storageId } : null,
      blobHandler: () => (req, res) => { res.writeHead(200); res.end(`blob ${req.headers.host}`); } }),
    searchRouter: () => ({ services: new Map([['pilot-search', { resourceId: searchId }]]),
      handler: () => (req, res) => { res.writeHead(200); res.end(`search ${req.headers.host}`); } }),
    store: { resources }, blobEndpoints: ['STORAGE_ENDPOINT'], searchEndpoints: ['SEARCH_ENDPOINT'],
    entraJwks: { tenantId: subscription, keys: [{ kty: 'RSA', kid: 'public-test-key', n: 'abc', e: 'AQAB' }] },
    observe: event => observed.push(event),
  });
  const resource = { id: `${group}/providers/Microsoft.App/containerApps/pilot-ingress`,
    type: 'Microsoft.App/containerApps', name: 'pilot-ingress', properties: { template: { containers: [{ env: [
      { name: 'STORAGE_ENDPOINT', value: 'https://pilotdocs.blob.core.windows.net/' },
      { name: 'SEARCH_ENDPOINT', value: 'https://pilot-search.search.windows.net/' },
    ] }] } } };
  const originalMask = process.umask(0o077);
  try {
    platform = await prepare({ resource, signal: new AbortController().signal, directory, gateway: '127.0.0.1' });
    assert.equal(platform.env.IDENTITY_HEADER, 'local-header');
    assert.equal(platform.extraHosts.length, 3);
    // The stub handler answers 403 without a body; the Host check answers with its code.
    const identity = headers => new Promise((done, fail) => {
      httpRequest(platform.env.IDENTITY_ENDPOINT, { headers }, res => {
        let body = ''; res.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => done(body));
      }).on('error', fail).end();
    });
    assert.equal(await identity({}), '');
    assert.match(await identity({ host: 'rebind.attacker.example' }), /HostNotAllowed/);
    assert.match(await identity({ origin: 'https://evil.example' }), /OriginNotAllowed/);
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(directory, 'container-pilot-ingress-ca.pem'))).mode & 0o777, 0o644);
      assert.equal((await stat(join(directory, 'container-pilot-ingress-key.pem'))).mode & 0o077, 0);
    }
    const ca = await readFile(join(directory, 'container-pilot-ingress-ca.pem'));
    for (const [setting, expected] of [['STORAGE_ENDPOINT', 'blob'], ['SEARCH_ENDPOINT', 'search']]) {
      const endpoint = new URL(platform.env[setting]);
      const result = await new Promise((done, fail) => {
        const req = request(endpoint, { ca, lookup: (_hostname, options, callback) => options.all
          ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4) }, res => {
          let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
          res.on('end', () => done({ status: res.statusCode, body }));
        });
        req.on('error', fail); req.end();
      });
      assert.equal(result.status, 200);
      assert.equal(result.body, `${expected} ${endpoint.host}`);
    }
    const keysEndpoint = new URL(platform.env.ENTRA_JWKS_URI);
    const keys = await new Promise((done, fail) => {
      const req = request(keysEndpoint, { ca, lookup: (_hostname, options, callback) => options.all
        ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4) }, res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
        res.on('end', () => done({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', fail); req.end();
    });
    assert.equal(keys.status, 200);
    assert.deepEqual(keys.body.keys.map(key => key.kid), ['public-test-key']);
    assert.deepEqual(observed.map(event => event.surface), ['blob-app', 'search', 'entra-public-keys']);
    await assert.rejects(prepare({ resource: { ...resource, properties: { template: { containers: [{ env: [
      { name: 'STORAGE_ENDPOINT', value: 'https://attacker.invalid/' },
    ] }] } } }, signal: new AbortController().signal, directory, gateway: '127.0.0.1' }));
  } finally {
    process.umask(originalMask);
    await platform?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
  assert.equal(revoked, true);
});

test('native Container App platform observes service calls with malformed authorization encoding', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-container-platform-'));
  const observed = [];
  let platform;
  const prepare = createNativeContainerAppPlatform({
    identityService: { trust: {}, bind() { return { identityHeader: 'local-header',
      handler: (_req, res) => { res.writeHead(403); res.end(); }, revoke() {} }; } },
    storageRouter: () => ({ account: () => null }),
    serviceEndpoints: [{ setting: 'OPENAI_ENDPOINT', hostPattern: /^pilot\.openai\.azure\.com$/, surface: 'openai',
      handler: () => (_req, res) => { res.writeHead(200); res.end('ok'); } }],
    observe: event => observed.push(event),
  });
  const resource = { id: `${group}/providers/Microsoft.App/containerApps/pilot-ingress`,
    type: 'Microsoft.App/containerApps', name: 'pilot-ingress', properties: { template: { containers: [{ env: [
      { name: 'OPENAI_ENDPOINT', value: 'https://pilot.openai.azure.com/' },
    ] }] } } };
  try {
    platform = await prepare({ resource, signal: new AbortController().signal, directory, gateway: '127.0.0.1' });
    const ca = await readFile(join(directory, 'container-pilot-ingress-ca.pem'));
    const endpoint = new URL(platform.env.OPENAI_ENDPOINT);
    for (const authorization of ['%E0%A4%A', 'SharedAccessSignature%20type%3Daad%26sig%3Dlocal']) {
      const status = await new Promise((done, fail) => {
        const req = request(endpoint, { ca, headers: { authorization }, lookup: (_hostname, options, callback) => options.all
          ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4) }, res => {
          res.resume(); res.on('end', () => done(res.statusCode));
        });
        req.on('error', fail); req.end();
      });
      assert.equal(status, 200);
    }
    assert.deepEqual(observed.map(event => [event.surface, event.bearer, event.status]),
      [['openai', false, 200], ['openai', true, 200]]);
  } finally {
    await platform?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the calls of a Container App are recorded, and covered only for the hosts wired for it over HTTP', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-container-platform-')), flow = createFlowRecorder();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prepare = createNativeContainerAppPlatform({ flow, storageRouter: () => ({ account: () => null }),
    identityService: { trust: {}, bind: () => ({ identityHeader: 'local-header', handler: (_req, res) => res.end(), revoke() {} }) },
    serviceEndpoints: [{ setting: 'OPENAI_ENDPOINT', hostPattern: /^pilot\.openai\.azure\.com$/, handler: () => (_req, res) => res.end() }],
    tcpEndpoints: [{ setting: 'SQL_HOST', hostPattern: /^pilot\.database\.windows\.net$/, start: async () => ({ async dispose() {} }) }] });
  const platform = await prepare({ signal: new AbortController().signal, directory, gateway: '127.0.0.1', resource: { id: `${group}/providers/Microsoft.App/containerApps/web`, type: 'Microsoft.App/containerApps', name: 'web',
    properties: { configuration: { ingress: { fqdn: 'web.fixture.globalstack.local' } }, template: { containers: [{ env: [
      { name: 'OPENAI_ENDPOINT', value: 'https://pilot.openai.azure.com/' }, { name: 'SQL_HOST', value: 'pilot.database.windows.net' }] }] } } } });
  t.after(() => platform.dispose());
  await checkAppCalls({ flow, platform, endpoint: platform.env.OPENAI_ENDPOINT, ca: await readFile(join(directory, 'container-web-ca.pem')), app: 'web.fixture.globalstack.local',
    covered: ['pilot.openai.azure.com'], uncovered: ['pilot.database.windows.net', 'pilotdocs.blob.core.windows.net', 'api.example.com'] });
});
