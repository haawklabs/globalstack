import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createFunctionsRouterServer } from '../../azure-data-plane/src/functions-router.mjs';
import { createAppServiceLifecycle } from '../../azure-data-plane/src/app-service-lifecycle.mjs';
import { createAppServiceRouter } from '../../azure-data-plane/src/app-service-router.mjs';
import { createDockerAppServiceProvisioner } from '../../azure-data-plane/src/docker-app-service-provisioner.mjs';
import { close, fakeAppServiceProvisioner, listen, request, subscriptionId, token, zip } from './app-service-fixture.mjs';

const group = 'web-runtime';
const base = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Web`;
const api = '?api-version=2024-11-01';
const basic = credentials => ({ authorization: `Basic ${Buffer.from(`${credentials.publishingUserName}:${credentials.publishingPassword}`).toString('base64')}` });

async function environment(t, appServiceOptions = {}) {
  const store = new ResourceStore(), fake = fakeAppServiceProvisioner();
  store.putResourceGroup(subscriptionId, group, { location: 'swedencentral' });
  const runtime = createEmulatorRuntime({ store, appServiceProvisioner: fake.provision, appServiceOptions });
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource,
    functionsRouter: runtime.functionsRouter, appServiceRouter: runtime.appServiceRouter });
  const web = createFunctionsRouterServer(runtime.functionsRouter);
  const armOrigin = await listen(arm), webOrigin = await listen(web);
  t.after(async () => { await runtime.dispose(); await close(web); await close(arm); });
  const send = async (method, path, body) => {
    const response = await fetch(`${armOrigin}${base}/${path}${api}`, { method,
      headers: { ...token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const visit = (host, path = '/', options = {}) => request(webOrigin, path, { host, ...options });
  const settle = () => runtime.appServiceLifecycle.settle();
  await send('PUT', 'serverfarms/plan', { location: 'swedencentral', kind: 'linux', sku: { name: 'S1', tier: 'Standard' }, properties: { reserved: true } });
  return { store, fake, runtime, send, visit, settle };
}

const nodeApp = (extra = {}, properties = {}) => ({ location: 'swedencentral', kind: 'app,linux',
  properties: { serverFarmId: `${base}/serverfarms/plan`, ...properties, siteConfig: { linuxFxVersion: 'NODE|22-lts', ...extra } } });

test('zip deployment starts the stack worker, routes the default hostname and records Kudu deployments', async t => {
  const { send, visit, settle, fake, runtime } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp({ appSettings: [{ name: 'GREETING', value: 'hej' }] }));
  const empty = await visit('shop.azurewebsites.net');
  assert.equal(empty.status, 200); assert.match(empty.text, /waiting for your content/);
  assert.equal(fake.started.length, 0);

  const scm = 'shop.scm.azurewebsites.net';
  assert.equal((await visit(scm, '/api/zipdeploy', { method: 'POST', body: 'x' })).status, 401);
  assert.equal((await visit(scm, '/api/deployments', { headers: { authorization: `Basic ${Buffer.from('$shop:wrong').toString('base64')}` } })).status, 401);
  const credentials = (await send('POST', 'sites/shop/config/publishingcredentials/list')).body.properties;
  const deployed = await visit(scm, '/api/zipdeploy', { method: 'POST', headers: basic(credentials), body: zip({ 'server.js': 'listen()', 'version.txt': 'v1' }) });
  assert.equal(deployed.status, 200);
  await settle();
  const first = await visit('shop.azurewebsites.net', '/orders?id=1');
  assert.equal(first.status, 200);
  assert.deepEqual([first.json.version, first.json.settings.GREETING, first.json.path, first.json.host], ['v1', 'hej', '/orders?id=1', 'shop.azurewebsites.net']);
  assert.deepEqual(first.json.files, ['server.js', 'version.txt']);

  assert.equal((await visit(scm, '/api/zipdeploy', { method: 'POST', headers: basic(credentials), body: 'not a zip package at all' })).status, 400);
  const queued = await visit(scm, '/api/publish?type=zip&async=true', { method: 'POST', headers: token, body: zip({ 'server.js': '', 'version.txt': 'v2' }) });
  assert.equal(queued.status, 202); assert.equal(queued.headers.location, `https://${scm}/api/deployments/latest`);
  assert.equal((await visit(scm, '/api/publish?type=war', { method: 'POST', headers: token, body: 'x' })).status, 501);
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v2');
  assert.equal(fake.running().length, 1); assert.equal(fake.started.length, 2);

  const deployments = (await visit(scm, '/api/deployments', { headers: token })).json;
  assert.equal(deployments.length, 2);
  assert.deepEqual(deployments.map(item => [item.deployer, item.status, item.complete, item.active]), [['OneDeploy', 4, true, true], ['ZipDeploy', 4, true, false]]);
  const latest = (await visit(scm, '/api/deployments/latest', { headers: token })).json;
  assert.equal(latest.id, deployments[0].id); assert.equal(latest.site_name, 'shop');
  assert.equal((await visit(scm, `/api/deployments/${deployments[1].id}`, { headers: token })).json.id, deployments[1].id);
  assert.match((await visit(scm, '/api/deployments/latest/log', { headers: token })).json[0].message, /Deployment successful/);
  assert.equal((await visit(scm, '/api/deployments/missing', { headers: token })).status, 404);
  assert.equal(runtime.appServiceLifecycle.status(`${base}/sites/shop`), 'running');

  await send('PUT', 'sites/shop/config/appsettings', { properties: { GREETING: 'hallo' } });
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).json.settings.GREETING, 'hallo');
  assert.equal(fake.running().length, 1);
});

test('stop, start, restart and httpsOnly apply to the routed app without losing deployed content', async t => {
  const { send, visit, settle, fake, runtime } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp());
  await visit('shop.scm.azurewebsites.net', '/api/zipdeploy', { method: 'POST', headers: token, body: zip({ 'index.js': '', 'version.txt': 'v1' }) });
  await settle();
  assert.equal((await send('POST', 'sites/shop/stop')).status, 200);
  await settle();
  const stopped = await visit('shop.azurewebsites.net');
  assert.equal(stopped.status, 403); assert.match(stopped.text, /This web app is stopped/);
  assert.equal(fake.running().length, 0);
  assert.equal((await send('POST', 'sites/shop/start')).status, 200);
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v1');
  await send('POST', 'sites/shop/restart'); await settle();
  assert.equal(fake.running().length, 1); assert.equal(fake.started.length, 3);

  await send('PUT', 'sites/shop', nodeApp({}, { httpsOnly: true }));
  await settle();
  const redirected = await visit('shop.azurewebsites.net', '/cart?x=1');
  assert.equal(redirected.status, 301); assert.equal(redirected.headers.location, 'https://shop.azurewebsites.net/cart?x=1');
  runtime.appServiceRouter.isHttps = () => true;
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v1');
});

test('slots get their own hostname, content and credentials, and swap exchanges content and settings', async t => {
  const { send, visit, settle, fake } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp({ appSettings: [{ name: 'COLOR', value: 'blue' }, { name: 'ENV', value: 'production' }] }));
  await visit('shop.scm.azurewebsites.net', '/api/zipdeploy', { method: 'POST', headers: token, body: zip({ 'index.js': '', 'version.txt': 'v1' }) });
  await send('PUT', 'sites/shop/slots/staging', { properties: { siteConfig: { linuxFxVersion: 'NODE|22-lts',
    appSettings: [{ name: 'COLOR', value: 'green' }, { name: 'ENV', value: 'staging' }] } } });
  await send('PUT', 'sites/shop/config/slotConfigNames', { properties: { appSettingNames: ['ENV'] } });
  assert.match((await visit('shop-staging.azurewebsites.net')).text, /waiting for your content/);

  const slotCredentials = (await send('POST', 'sites/shop/slots/staging/config/publishingcredentials/list')).body.properties;
  const productionCredentials = (await send('POST', 'sites/shop/config/publishingcredentials/list')).body.properties;
  const scm = 'shop-staging.scm.azurewebsites.net';
  assert.equal((await visit(scm, '/api/deployments', { headers: basic(productionCredentials) })).status, 401);
  assert.equal((await visit(scm, '/api/zipdeploy', { method: 'POST', headers: basic(slotCredentials), body: zip({ 'index.js': '', 'version.txt': 'v2' }) })).status, 200);
  await settle();
  const slot = await visit('shop-staging.azurewebsites.net');
  assert.deepEqual([slot.json.worker, slot.json.version, slot.json.settings.COLOR], ['shop/staging', 'v2', 'green']);
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v1');

  assert.equal((await send('POST', 'sites/shop/slots/staging/slotsswap', { targetSlot: 'production', preserveVnet: true })).status, 200);
  await settle();
  const production = (await visit('shop.azurewebsites.net')).json, staging = (await visit('shop-staging.azurewebsites.net')).json;
  assert.deepEqual([production.worker, production.version, production.settings.COLOR, production.settings.ENV], ['shop', 'v2', 'green', 'production']);
  assert.deepEqual([staging.worker, staging.version, staging.settings.COLOR, staging.settings.ENV], ['shop/staging', 'v1', 'blue', 'staging']);
  assert.equal((await visit('shop.scm.azurewebsites.net', '/api/deployments/latest', { headers: token })).json.id, production.deploymentId);
  assert.equal(fake.running().length, 2);

  assert.equal((await send('DELETE', 'sites/shop')).status, 200);
  await settle();
  assert.equal(fake.running().length, 0);
  assert.equal((await visit('shop-staging.azurewebsites.net')).status, 404);
});

test('custom containers, record-only sites and Easy Auth', async t => {
  const { send, visit, settle, fake, store } = await environment(t);
  await send('PUT', 'sites/api', { location: 'swedencentral', kind: 'app,linux,container',
    properties: { serverFarmId: `${base}/serverfarms/plan`, siteConfig: { linuxFxVersion: 'DOCKER|registry.local/api:1' } } });
  await settle();
  assert.equal((await visit('api.azurewebsites.net')).json.image, 'DOCKER|registry.local/api:1');
  assert.equal((await visit('api.scm.azurewebsites.net', '/api/zipdeploy', { method: 'POST', headers: token, body: zip({ 'a.txt': '' }) })).status, 400);

  await send('PUT', 'serverfarms/windows', { location: 'swedencentral', kind: 'app', sku: { name: 'S1', tier: 'Standard' }, properties: {} });
  await send('PUT', 'sites/legacy', { location: 'swedencentral', kind: 'app', properties: { serverFarmId: `${base}/serverfarms/windows` } });
  const windows = await visit('legacy.azurewebsites.net');
  assert.equal(windows.status, 501); assert.equal(windows.json.error.code, 'GlobalStackAppServiceRuntimeNotEmulated');
  assert.match(windows.json.error.message, /Windows web apps/);
  await send('PUT', 'sites/php', nodeApp({ linuxFxVersion: 'PHP|8.3' }));
  assert.match((await visit('php.azurewebsites.net')).json.error.message, /PHP\|8\.3/);
  assert.equal((await visit('php.scm.azurewebsites.net', '/api/zipdeploy', { method: 'POST', headers: token, body: zip({ 'index.php': '' }) })).status, 200);
  assert.equal(fake.started.length, 1);

  const id = `${base}/sites/api`;
  store.resources.set(`${id}/config/authsettingsv2`.toLowerCase(), { id: `${id}/config/authsettingsV2`, type: 'Microsoft.Web/sites/config', properties: {
    platform: { enabled: true }, globalValidation: { requireAuthentication: true, unauthenticatedClientAction: 'Return401' },
    identityProviders: { azureActiveDirectory: { enabled: true, registration: { clientId: '11111111-1111-4111-8111-111111111111',
      openIdIssuer: `https://login.microsoftonline.com/22222222-2222-4222-8222-222222222222/v2.0` } } } } });
  const denied = await visit('api.azurewebsites.net');
  assert.equal(denied.status, 401); assert.match(denied.headers['www-authenticate'], /^Bearer realm="api.azurewebsites.net"/);
});

test('the lifecycle replaces a worker on a new deployment and probes the health check path', async () => {
  const router = createAppServiceRouter(), events = [];
  const lifecycle = createAppServiceLifecycle({ router, healthIntervalMs: 60000, provision: async ({ resource, content }) => {
    events.push(`start:${content?.deploymentId ?? 'none'}`);
    return { origin: 'http://127.0.0.1:1', dispose: async () => events.push('stop') };
  } });
  const resource = { id: `${base}/sites/shop/slots/staging`, name: 'shop/staging', kind: 'app,linux',
    properties: { defaultHostName: 'shop-staging.azurewebsites.net', siteConfig: { linuxFxVersion: 'NODE|20-lts', healthCheckPath: '/health' } } };
  router.register(resource);
  lifecycle.sync(resource); await lifecycle.settle();
  assert.equal(lifecycle.status(resource.id), 'unmanaged');
  router.sites.get(resource.id.toLowerCase()).content = { deploymentId: 'd1', files: new Map() };
  lifecycle.sync(resource); await lifecycle.settle();
  assert.equal(lifecycle.status(resource.id), 'running'); assert.equal(lifecycle.health(resource.id).status, 'Healthy');
  assert.ok(router.nativeWorkers.has(resource.id.toLowerCase()));
  router.sites.get(resource.id.toLowerCase()).content = { deploymentId: 'd2', files: new Map() };
  lifecycle.sync(resource); await lifecycle.settle();
  assert.deepEqual(events, ['start:d1', 'stop', 'start:d2']);
  await lifecycle.dispose();
});

test('the Docker provisioner runs only approved images with mounted content and never surfaces Docker errors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-appsvc-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = `sha256:${'a'.repeat(64)}`, calls = [];
  let mounted;
  const exec = async (command, args, options) => {
    calls.push([command, ...args]);
    if (args[0] === 'image') return { stdout: `${image}\n` };
    if (args[0] === 'run') {
      const volume = args[args.indexOf('-v') + 1];
      mounted = volume.split(':')[0];
      assert.equal(await readFile(join(mounted, 'lib/version.txt'), 'utf8'), 'v1');
      assert.equal(options.env.GREETING, 'hej');
      return { stdout: 'container' };
    }
    if (args[0] === 'inspect') return { stdout: JSON.stringify([{ NetworkSettings: { Networks: { appnet: { IPAddress: '172.20.0.5' } } } }]) };
    return { stdout: '' };
  };
  const probed = [];
  const provision = createDockerAppServiceProvisioner({ images: new Map([['node:22-bookworm-slim', image]]), directory, network: 'appnet', dockerWorkloads: true,
    exec, statfs: async () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }), probe: async origin => { probed.push(origin); return true; } });
  const resource = { id: `${base}/sites/shop`, name: 'shop', kind: 'app,linux', properties: { defaultHostName: 'shop.azurewebsites.net',
    siteConfig: { linuxFxVersion: 'NODE|22-lts', appSettings: [{ name: 'GREETING', value: 'hej' }] } } };
  const content = { deploymentId: 'd1', files: new Map([['index.js', Buffer.from('')], ['lib/version.txt', Buffer.from('v1')]]) };
  const worker = await provision({ resource, content, signal: new AbortController().signal });
  assert.equal(worker.origin, 'http://172.20.0.5:8080'); assert.deepEqual(probed, ['http://172.20.0.5:8080']);
  const run = calls.find(call => call[1] === 'run');
  assert.ok(run.includes('--pull') && run.includes('never') && run.includes('globalstack.managed=app-service'));
  assert.ok(run.includes(`globalstack.resource-id=${resource.id.toLowerCase()}`));
  assert.ok(run.includes(`${mounted}:/home/site/wwwroot:ro`));
  assert.deepEqual(run.slice(-4), [image, 'sh', '-c', 'node index.js']);
  assert.ok(run.includes('PORT') && !run.some(arg => arg.includes('hej')));
  await worker.dispose();
  assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', calls.find(call => call[1] === 'run')[calls.find(call => call[1] === 'run').indexOf('--name') + 1]]);
  await assert.rejects(stat(mounted));

  await assert.rejects(provision({ resource: { ...resource, properties: { ...resource.properties, siteConfig: { linuxFxVersion: 'PYTHON|3.12', appCommandLine: 'python main.py' } } }, content,
    signal: new AbortController().signal }), /python:3.12-slim-bookworm is not approved/);
  const failing = createDockerAppServiceProvisioner({ images: new Map([['node:22-bookworm-slim', image]]), directory, network: 'appnet', dockerWorkloads: true,
    statfs: async () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }), exec: async (command, args) => {
      if (args[0] === 'run') throw Object.assign(new Error('docker: secret-value leaked'), { stderr: 'secret-value' });
      return exec(command, args, {});
    } });
  await assert.rejects(failing({ resource, content, signal: new AbortController().signal }), error => error.message === 'App Service worker provisioning failed');
  const disabled = createDockerAppServiceProvisioner({ images: new Map([['node:22-bookworm-slim', image]]), directory, network: 'appnet', dockerWorkloads: false });
  await assert.rejects(disabled({ resource, content, signal: new AbortController().signal }), /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS/);
});
