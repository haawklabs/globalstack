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

async function environment(t, appServiceOptions = {}, { workers = true } = {}) {
  const store = new ResourceStore(), fake = fakeAppServiceProvisioner();
  store.putResourceGroup(subscriptionId, group, { location: 'swedencentral' });
  const runtime = createEmulatorRuntime({ store, appServiceProvisioner: workers ? fake.provision : undefined, appServiceOptions });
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
  const deploy = (site, version, query = '') => visit(`${site}.scm.azurewebsites.net`, `/api/zipdeploy${query}`, { method: 'POST', headers: token, body: zip({ 'index.js': '', 'version.txt': version }) });
  const history = async site => (await visit(`${site}.scm.azurewebsites.net`, '/api/deployments', { headers: token })).json;
  await send('PUT', 'serverfarms/plan', { location: 'swedencentral', kind: 'linux', sku: { name: 'S1', tier: 'Standard' }, properties: { reserved: true } });
  return { store, fake, runtime, send, visit, settle, deploy, history };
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
  assert.equal(queued.status, 202);
  assert.equal((await visit(scm, '/api/publish?type=war', { method: 'POST', headers: token, body: 'x' })).status, 501);
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v2');
  assert.equal(fake.running().length, 1); assert.equal(fake.started.length, 2);

  const deployments = (await visit(scm, '/api/deployments', { headers: token })).json;
  assert.equal(deployments.length, 2);
  assert.deepEqual(deployments.map(item => [item.deployer, item.status, item.complete, item.active]), [['OneDeploy', 4, true, true], ['ZipDeploy', 4, true, false]]);
  const latest = (await visit(scm, '/api/deployments/latest', { headers: token })).json;
  assert.equal(latest.id, deployments[0].id); assert.equal(queued.headers.location, `https://${scm}/api/deployments/${latest.id}`); assert.equal(latest.site_name, 'shop');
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
  const { send, visit, settle, fake, store, deploy, history } = await environment(t);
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
  for (const [site, reason] of [['php', /PHP\|8\.3/], ['legacy', /Windows web apps/]]) {
    const refused = await deploy(site, 'v1');
    assert.deepEqual([refused.status, refused.json.error.code], [501, 'GlobalStackAppServiceRuntimeNotEmulated']);
    assert.match(refused.json.error.message, reason);
    assert.deepEqual(await history(site), []);
  }
  assert.equal(fake.started.length, 1);

  const id = `${base}/sites/api`;
  store.resources.set(`${id}/config/authsettingsv2`.toLowerCase(), { id: `${id}/config/authsettingsV2`, type: 'Microsoft.Web/sites/config', properties: {
    platform: { enabled: true }, globalValidation: { requireAuthentication: true, unauthenticatedClientAction: 'Return401' },
    identityProviders: { azureActiveDirectory: { enabled: true, registration: { clientId: '11111111-1111-4111-8111-111111111111',
      openIdIssuer: `https://login.microsoftonline.com/22222222-2222-4222-8222-222222222222/v2.0` } } } } });
  const denied = await visit('api.azurewebsites.net');
  assert.equal(denied.status, 401); assert.match(denied.headers['www-authenticate'], /^Bearer realm="api.azurewebsites.net"/);
});

const summary = items => items.map(item => [item.status, item.complete, item.active]);
const gate = () => { let open; const opened = new Promise(done => { open = done; }); return { opened, open }; };

test('a zip deployment is refused when no worker can run it', async t => {
  const { send, visit, deploy, history } = await environment(t, {}, { workers: false });
  await send('PUT', 'sites/shop', nodeApp());
  const refused = await deploy('shop', 'v1', '?isAsync=true');
  assert.deepEqual([refused.status, refused.json.error.code], [501, 'GlobalStackAppServiceWorkersDisabled']);
  assert.match(refused.json.error.message, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
  assert.equal((await visit('shop.scm.azurewebsites.net', '/api/zipdeploy', { method: 'POST', headers: token, body: 'not a zip package at all' })).status, 400);
  await send('POST', 'sites/shop/stop');
  assert.equal((await deploy('shop', 'v1')).status, 501);
  assert.deepEqual(await history('shop'), []);
});

test('a stopped web app stores the package and runs it on the next start', async t => {
  const { send, visit, settle, fake, runtime, deploy, history } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp());
  assert.equal((await deploy('shop', 'v1')).status, 200);
  await send('POST', 'sites/shop/stop');
  await settle();
  assert.equal((await deploy('shop', 'v2')).status, 200);
  assert.deepEqual(summary(await history('shop')), [[4, true, true], [4, true, false]]);
  for (const path of ['latest', 'latest/log']) {
    const { json } = await visit('shop.scm.azurewebsites.net', `/api/deployments/${path}`, { headers: token });
    assert.equal((json[0] ?? json).message, 'Content stored. 2 files run when the web app is started.');
  }
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).status, 403);
  assert.equal(fake.started.length, 1);
  await send('POST', 'sites/shop/start');
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v2');

  await send('POST', 'sites/shop/stop');
  await settle();
  assert.equal((await deploy('shop', 'v3', '?isAsync=true')).status, 202);
  fake.onStart = async () => { throw new Error('no start command'); };
  await send('POST', 'sites/shop/start');
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).status, 503);
  assert.match(runtime.appServiceLifecycle.error(`${base}/sites/shop`), /no start command/);
});

test('the stored package of a disabled web app names what the app needs to run', async t => {
  const { send, deploy, history } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp({}, { enabled: false }));
  assert.equal((await deploy('shop', 'v1')).status, 200);
  assert.equal((await history('shop'))[0].message, 'Content stored. 2 files run when the web app is enabled.');
  await send('POST', 'sites/shop/stop');
  assert.equal((await deploy('shop', 'v2')).status, 200);
  assert.equal((await history('shop'))[0].message, 'Content stored. 2 files run when the web app is enabled and started.');
});

test('a deployment whose worker never starts fails with the reason and can be repeated', { timeout: 30000 }, async t => {
  const { send, visit, fake, deploy, history } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp());
  fake.onStart = async () => { throw new Error('the image is not local'); };
  const failed = await deploy('shop', 'v1');
  assert.deepEqual([failed.status, failed.json.error.code], [400, 'DeploymentFailed']);
  assert.match(failed.json.error.message, /the image is not local/);
  assert.deepEqual(summary(await history('shop')), [[3, true, false]]);
  assert.match((await visit('shop.scm.azurewebsites.net', '/api/deployments/latest/log', { headers: token })).json[0].message, /the image is not local/);
  assert.equal((await visit('shop.azurewebsites.net')).status, 503);
  const queued = await deploy('shop', 'v1', '?isAsync=true');
  assert.equal(queued.status, 202);
  while (!(await history('shop'))[0].complete);
  fake.onStart = null;
  assert.equal((await deploy('shop', 'v1')).status, 200);
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v1');
  // The address of the failed deployment still tells its own result.
  assert.equal((await visit('shop.scm.azurewebsites.net', new URL(queued.headers.location).pathname, { headers: token })).json.status, 3);
});

test('an async deployment stays pending until its worker starts, blocks a swap and gives way to a newer one', { timeout: 30000 }, async t => {
  const { send, visit, settle, fake, deploy, history } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp());
  await send('PUT', 'sites/shop/slots/staging', nodeApp());
  const { opened, open } = gate();
  fake.onStart = () => opened;
  assert.equal((await deploy('shop', 'v1', '?isAsync=true')).status, 202);
  const latest = () => visit('shop.scm.azurewebsites.net', '/api/deployments/latest', { headers: token });
  const pending = await latest();
  assert.equal(pending.status, 202);
  assert.deepEqual([...summary([pending.json]), pending.json.end_time, pending.json.last_success_end_time], [[0, false, false], null, null]);
  assert.equal((await send('POST', 'sites/shop/slots/staging/slotsswap', { targetSlot: 'production' })).status, 409);
  // A restart meanwhile starts the same package again.
  assert.equal((await send('POST', 'sites/shop/restart')).status, 200);
  open();
  while ((await latest()).status === 202);
  assert.deepEqual(summary(await history('shop')), [[4, true, true]]);
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v1');
  assert.equal(fake.running().length, 1);

  // A pending deployment gives way to a newer one. When that one fails, the version that ran comes back.
  fake.onStart = ({ content, signal }) => {
    const version = content.files.get('version.txt').toString();
    if (version === 'broken') throw new Error('no start command');
    if (version === 'slow') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  for (const [version, status, serves] of [['broken', 400, 'v1'], ['v2', 200, 'v2']]) {
    assert.equal((await deploy('shop', 'slow', '?isAsync=true')).status, 202);
    assert.equal((await deploy('shop', version)).status, status);
    while ((await history('shop')).some(item => !item.complete));
    await settle();
    assert.equal((await visit('shop.azurewebsites.net')).json.version, serves);
  }
  assert.deepEqual(summary(await history('shop')), [[4, true, true], [3, true, false], [3, true, false], [3, true, false], [4, true, false]]);
});

test('a deployment whose worker already runs counts as started when a newer one arrives', async () => {
  const router = createAppServiceRouter();
  const lifecycle = createAppServiceLifecycle({ router, provision: async ({ content }) => {
    if (content.files.has('broken')) throw new Error('no start command');
    return { origin: 'http://127.0.0.1:1', dispose: async () => {} };
  } });
  const resource = { id: `${base}/sites/shop`, name: 'shop', kind: 'app,linux',
    properties: { defaultHostName: 'shop.azurewebsites.net', siteConfig: { linuxFxVersion: 'NODE|22-lts' } } };
  router.register(resource);
  const entry = router.sites.get(resource.id.toLowerCase());
  const deploy = name => {
    const deployment = router.recordDeployment(entry, resource, { deployer: 'ZipDeploy', scmHost: 'shop.scm.azurewebsites.net' });
    return { deployment, ended: router.deploy(entry, resource, deployment, new Map([[name, Buffer.from('')]])) };
  };
  const first = deploy('index.js');
  while (lifecycle.status(resource.id) !== 'running') await null;
  assert.equal(first.deployment.complete, false);
  const second = deploy('broken');
  await Promise.all([first.ended, second.ended]); await lifecycle.settle();
  assert.deepEqual(summary([first.deployment, second.deployment]), [[4, true, true], [3, true, false]]);
  assert.equal(router.activeContent(resource.id).deploymentId, first.deployment.id);
  // The result is set as soon as the worker runs, so a stop right after it cannot undo the deployment.
  const third = deploy('server.js');
  while (lifecycle.status(resource.id) !== 'running') await null;
  await new Promise(done => process.nextTick(done));
  lifecycle.remove(resource);
  assert.deepEqual(summary([third.deployment]), [[4, true, true]]);
  await third.ended; await lifecycle.settle();
  assert.equal(router.activeContent(resource.id).deploymentId, third.deployment.id);
  await lifecycle.dispose();
});

test('a failed replacement leaves the previous version active and running, also through a slot swap', async t => {
  const { send, visit, settle, fake, deploy, history } = await environment(t);
  await send('PUT', 'sites/shop', nodeApp());
  await send('PUT', 'sites/shop/slots/staging', nodeApp());
  assert.equal((await deploy('shop', 'v1')).status, 200);
  assert.equal((await deploy('shop-staging', 'v2')).status, 200);
  fake.onStart = async ({ content }) => { if (content.files.get('version.txt').toString() === 'v3') throw new Error('no start command'); };
  assert.equal((await deploy('shop-staging', 'v3')).status, 400);
  await settle();
  assert.equal((await visit('shop-staging.azurewebsites.net')).json.version, 'v2');
  assert.deepEqual(summary(await history('shop-staging')), [[3, true, false], [4, true, true]]);

  assert.equal((await send('POST', 'sites/shop/slots/staging/slotsswap', { targetSlot: 'production' })).status, 200);
  await settle();
  assert.equal((await visit('shop.azurewebsites.net')).json.version, 'v2');
  assert.equal((await visit('shop-staging.azurewebsites.net')).json.version, 'v1');
  assert.deepEqual(summary(await history('shop')), [[3, true, false], [4, true, true]]);
  for (let count = 0; count < 20; count++) assert.equal((await deploy('shop', 'v3')).status, 400);
  const kept = await history('shop');
  assert.equal(kept.length, 20); assert.equal(kept.filter(item => item.active).length, 1);
});

test('a synchronous deployment answers in bounded time, and stopping, changing or deleting the app ends it', { timeout: 30000 }, async t => {
  const { send, visit, settle, fake, deploy, history } = await environment(t, { deploymentWaitMs: 50 });
  await send('PUT', 'sites/shop', nodeApp());
  fake.onStart = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const slow = await deploy('shop', 'v1');
  assert.deepEqual([slow.status, slow.json.error.code], [504, 'DeploymentTimeout']);
  assert.equal(new URL(slow.headers.location).pathname, `/api/deployments/${(await history('shop'))[0].id}`);
  await send('POST', 'sites/shop/stop');
  while (!(await history('shop'))[0].complete);
  assert.deepEqual(summary(await history('shop')), [[3, true, false]]);
  await send('POST', 'sites/shop/start');

  assert.equal((await deploy('shop', 'v2')).status, 504);
  fake.onStart = null;
  await send('PUT', 'sites/shop', { ...nodeApp({ linuxFxVersion: 'DOCKER|registry.local/api:1' }), kind: 'app,linux,container' });
  while (!(await history('shop'))[0].complete);
  await settle();
  assert.deepEqual(summary(await history('shop')), [[3, true, false], [3, true, false]]);
  assert.equal((await visit('shop.azurewebsites.net')).json.image, 'DOCKER|registry.local/api:1');
  assert.equal(fake.started.length, 1);

  await send('PUT', 'sites/gone', nodeApp());
  const { opened, open } = gate();
  fake.onStart = () => opened;
  assert.equal((await deploy('gone', 'v1')).status, 504);
  assert.equal((await send('DELETE', 'sites/gone')).status, 200);
  open(); await settle();
  assert.equal((await visit('gone.scm.azurewebsites.net', '/api/deployments', { headers: token })).status, 404);
  assert.equal(fake.running().length, 1);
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
