import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createNativeFunctionsLifecycle, functionHealthCheck } from '../../azure-data-plane/src/native-functions-lifecycle.mjs';

const id = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/workers/providers/Microsoft.Web/sites/probed-app';
const site = (siteConfig = {}) => ({ id, name: 'probed-app', kind: 'functionapp,linux,container', properties: { serverFarmId: 'plan',
  siteConfig: { linuxFxVersion: 'DOCKER|image', healthCheckPath: '/healthz', appSettings: [{ name: 'WEBSITE_HEALTHCHECK_MAXPINGFAILURES', value: '2' }], ...siteConfig } } });
const until = async (predicate, ms = 3000) => { const end = Date.now() + ms; while (!predicate()) { if (Date.now() > end) throw new Error('condition not reached'); await new Promise(done => setTimeout(done, 10)); } };

test('the health check threshold follows WEBSITE_HEALTHCHECK_MAXPINGFAILURES within 2 to 10', () => {
  assert.deepEqual(functionHealthCheck(site()), { path: '/healthz', maxFailures: 2 });
  assert.equal(functionHealthCheck(site({ appSettings: [] })).maxFailures, 10);
  assert.equal(functionHealthCheck(site({ appSettings: [{ name: 'WEBSITE_HEALTHCHECK_MAXPINGFAILURES', value: '50' }] })).maxFailures, 10);
  assert.equal(functionHealthCheck(site({ appSettings: [{ name: 'WEBSITE_HEALTHCHECK_MAXPINGFAILURES', value: '1' }] })).maxFailures, 2);
  assert.equal(functionHealthCheck(site({ healthCheckPath: undefined })), null);
});

test('a worker failing its health check becomes Unhealthy, recovers on 2xx and is replaced when it stays unhealthy', async t => {
  let healthy = true, started = 0, stopped = 0;
  const servers = [];
  const provision = async () => {
    started += 1;
    const server = createServer((req, res) => { res.writeHead(req.url === '/healthz' && healthy ? 200 : 503); res.end(); });
    await new Promise(done => server.listen(0, '127.0.0.1', done)); servers.push(server);
    return { origin: `http://127.0.0.1:${server.address().port}`, dispose: async () => { stopped += 1; await new Promise(done => server.close(done)); } };
  };
  const router = { nativeWorkers: new Map() };
  const lifecycle = createNativeFunctionsLifecycle({ router, provision, healthIntervalMs: 20, healthReplaceAfterMs: 400 });
  t.after(() => lifecycle.dispose());
  lifecycle.sync(site()); await lifecycle.settle();
  await until(() => lifecycle.health(id)?.lastStatus === 200);
  assert.equal(lifecycle.health(id).status, 'Healthy');

  healthy = false;
  await until(() => lifecycle.health(id)?.status === 'Unhealthy');
  assert.ok(lifecycle.health(id).consecutiveFailures >= 2);
  healthy = true;
  await until(() => lifecycle.health(id)?.status === 'Healthy');
  assert.equal(lifecycle.health(id).consecutiveFailures, 0, 'a 2xx probe clears the failures');
  assert.equal(started, 1, 'a short outage does not replace the worker');

  healthy = false;
  await until(() => started === 2, 5000);
  await lifecycle.settle();
  assert.equal(stopped, 1, 'the unhealthy worker was disposed');
  assert.equal(lifecycle.status(id), 'running');
  assert.equal(lifecycle.health(id).replacements, 1);
});

test('a site without a health check path is never probed', async t => {
  let requests = 0;
  const server = createServer((req, res) => { requests += 1; res.end(); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const lifecycle = createNativeFunctionsLifecycle({ router: { nativeWorkers: new Map() }, healthIntervalMs: 10,
    provision: async () => ({ origin: `http://127.0.0.1:${server.address().port}`, dispose: async () => {} }) });
  t.after(() => lifecycle.dispose());
  lifecycle.sync(site({ healthCheckPath: undefined })); await lifecycle.settle();
  await new Promise(done => setTimeout(done, 100));
  assert.equal(requests, 0);
  assert.equal(lifecycle.health(id), null);
});

test('functionHealthCheck rejects protocol-relative and backslash-prefixed paths', () => {
  assert.equal(functionHealthCheck(site({ healthCheckPath: '//attacker.invalid/probe' })), null);
  assert.equal(functionHealthCheck(site({ healthCheckPath: '/\\attacker.invalid/probe' })), null);
  assert.equal(functionHealthCheck(site({ healthCheckPath: '/healthz' })).path, '/healthz');
});
