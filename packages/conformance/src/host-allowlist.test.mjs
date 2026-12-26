import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createHostAllowlist, createOriginAllowlist, ensureHostAllowlist, hostnameFromHeader, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createBlobStorageServer, createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { createKeyVaultRouter, createKeyVaultRouterServer } from '../../azure-data-plane/src/key-vault-router.mjs';
import { createKubernetesRouter, createKubernetesRouterServer } from '../../azure-data-plane/src/kubernetes-router.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return server;
}

function send(server, path, host, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method, headers: { host, ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('host header parsing strips ports, brackets and trailing dots', () => {
  assert.equal(hostnameFromHeader('LocalHost:4770'), 'localhost');
  assert.equal(hostnameFromHeader('[::1]:4770'), '::1');
  assert.equal(hostnameFromHeader('management.azure.com.'), 'management.azure.com');
  assert.equal(hostnameFromHeader('::1'), '::1');
});

test('host allowlist accepts loopback, addresses, Azure hostnames and configured hosts', () => {
  const allowed = createHostAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: 'emulator, *.dev.test ,.corp.test', GLOBALSTACK_ARM_HOST: 'bind-host' } });
  for (const host of [
    'localhost', 'localhost:4770', 'api.localhost:4770', '127.0.0.1:4770', '[::1]:4770', '10.224.10.25',
    'management.azure.com', 'login.microsoftonline.com', 'acct.blob.core.windows.net:10000', 'vault1.vault.azure.net',
    'store.azconfig.io', 'app.scm.azurewebsites.net', 'edge.azurefd.net', 'reg.azurecr.io',
    'emulator:4770', 'bind-host', 'a.dev.test', 'b.corp.test', undefined,
  ]) assert.equal(allowed(host), true, String(host));
  for (const host of [
    'attacker.example', 'localhost.attacker.example', 'azure.com.attacker.example', 'evilazure.com',
    'dev.test', 'emulator.attacker.example', '', '0.0.0.0.attacker.example',
  ]) assert.equal(allowed(host), false, host);
});

test('host allowlist rejects Azure suffixes whose DNS a customer can point anywhere', () => {
  const allowed = createHostAllowlist({ env: {} });
  for (const host of [
    'rebind.trafficmanager.net', 'app.trafficmanager.net:4770', 'app.env.eastus.azurecontainerapps.io',
    'aks-1234.hcp.eastus.azmk8s.io', 'aks-1234.privatelink.eastus.azmk8s.io',
  ]) assert.equal(allowed(host), false, host);

  const registered = createHostAllowlist({ env: {}, isRegisteredHost: name => name === 'aks-1234.hcp.eastus.azmk8s.io' });
  assert.equal(registered('AKS-1234.hcp.eastus.azmk8s.io:443'), true);
  assert.equal(registered('other.hcp.eastus.azmk8s.io'), false);
  assert.equal(createHostAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: '*.eastus.azmk8s.io' } })('other.hcp.eastus.azmk8s.io'), true);
});

test('kubernetes listener accepts only registered cluster hostnames', async t => {
  const clusterManager = {
    cluster: host => (host === 'aks-1234.hcp.eastus.azmk8s.io' ? { fqdn: host } : null),
    handler: () => (req, res) => res.end('ok'),
  };
  const server = await listen(t, createKubernetesRouterServer(createKubernetesRouter({ clusterManager })));
  assert.equal((await send(server, '/version', 'aks-1234.hcp.eastus.azmk8s.io:443')).status, 200);
  assert.equal((await send(server, '/version', 'rebind.hcp.eastus.azmk8s.io')).status, 403);
  assert.equal((await send(server, '/version', 'rebind.trafficmanager.net')).status, 403);
});

test('wildcard bind addresses do not widen the allowlist and * disables the check', () => {
  assert.equal(createHostAllowlist({ env: { GLOBALSTACK_HOST: '0.0.0.0', GLOBALSTACK_ARM_HOST: '::' } })('attacker.example'), false);
  assert.equal(createHostAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: '*' } })('attacker.example'), true);
});

test('control plane rejects rebound hosts before authentication or token issue', async t => {
  const server = await listen(t, createArmServer({ store: new ResourceStore() }));
  const health = await send(server, '/_globalstack/health', 'localhost:4770');
  assert.equal(health.status, 200);
  assert.equal((await send(server, '/_globalstack/health', 'management.azure.com')).status, 200);

  for (const [path, method] of [['/_globalstack/health', 'GET'], ['/tenant/oauth2/token', 'POST'], ['/subscriptions', 'GET']]) {
    const rejected = await send(server, path, 'rebind.attacker.example:4770', { method, headers: { authorization: 'Bearer globalstack-local-token' } });
    assert.equal(rejected.status, 403, path);
    const body = JSON.parse(rejected.text);
    assert.equal(body.error.code, 'HostNotAllowed');
    assert.match(body.error.message, /GLOBALSTACK_ALLOWED_HOSTS/);
  }
});

test('data-plane listeners keep Azure hostnames and reject unknown hosts', async t => {
  const blob = await listen(t, createBlobStorageServer(createStorageDataPlaneRouter({ store: new ResourceStore() })));
  assert.notEqual((await send(blob, '/', 'acct.blob.core.windows.net')).status, 403);
  assert.equal((await send(blob, '/', 'acct.blob.attacker.example')).status, 403);

  const vault = await listen(t, createKeyVaultRouterServer(createKeyVaultRouter()));
  assert.equal((await send(vault, '/secrets?api-version=7.4', 'rebind.attacker.example')).status, 403);
  assert.notEqual((await send(vault, '/secrets?api-version=7.4', 'vault1.vault.azure.net')).status, 403);
});

test('origin allowlist accepts loopback pages, configured hosts, listed origins and same-host pages', () => {
  const allowed = createOriginAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: 'emulator,*.dev.test', GLOBALSTACK_ALLOWED_ORIGINS: 'https://portal.example.test/' } });
  for (const origin of [undefined, 'http://localhost:3000', 'http://app.localhost', 'http://127.0.0.1:8080', 'http://[::1]:5173',
    'http://emulator:8080', 'https://a.dev.test', 'https://portal.example.test']) {
    assert.equal(allowed(origin, 'localhost:4770'), true, String(origin));
  }
  assert.equal(allowed('http://app.azurewebsites.net:7071', 'app.azurewebsites.net:7071'), true);
  for (const origin of ['https://evil.example', 'null', 'https://evil.azurewebsites.net', 'http://169.254.169.254',
    'http://10.0.0.5', 'https://portal.example.test:8443', 'http://localhost.evil.example']) {
    assert.equal(allowed(origin, 'localhost:4770'), false, origin);
  }
  assert.equal(createOriginAllowlist({ env: { GLOBALSTACK_ALLOWED_ORIGINS: '*' } })('https://evil.example', 'localhost'), true);
});

test('listeners reject cross-origin browser requests before authentication', async t => {
  const server = await listen(t, createArmServer({ store: new ResourceStore() }));
  const rejected = await send(server, '/subscriptions', 'localhost:4770', {
    headers: { origin: 'https://evil.example', authorization: 'Bearer globalstack-local-token' },
  });
  assert.equal(rejected.status, 403);
  assert.equal(JSON.parse(rejected.text).error.code, 'OriginNotAllowed');
  assert.equal((await send(server, '/_globalstack/health', 'localhost:4770', { headers: { origin: 'http://localhost:3000' } })).status, 200);

  const blob = await listen(t, createBlobStorageServer(createStorageDataPlaneRouter({ store: new ResourceStore() })));
  assert.equal((await send(blob, '/', 'acct.blob.core.windows.net', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.notEqual((await send(blob, '/', 'acct.blob.core.windows.net', { method: 'OPTIONS', headers: { origin: 'http://localhost:3000' } })).status, 403);
});

test('a server without a check of its own gets the default one, and an existing check is kept', async t => {
  const plain = createServer((req, res) => res.end('ok'));
  ensureHostAllowlist(plain);
  await listen(t, plain);
  assert.equal((await send(plain, '/', 'localhost')).status, 200);
  assert.equal((await send(plain, '/', 'rebind.attacker.example')).status, 403);

  const custom = createServer(withHostAllowlist((req, res) => res.end('ok'), { servesHost: host => host === 'shop.example' }));
  ensureHostAllowlist(custom);
  await listen(t, custom);
  assert.equal((await send(custom, '/', 'shop.example')).status, 200);
  assert.equal((await send(custom, '/', 'rebind.attacker.example')).status, 403);
});
