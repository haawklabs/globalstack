import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';
import { createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';
import { createPortalServer } from '../../azure-data-plane/src/portal-router.mjs';
import { createServer } from 'node:http';

const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));

// Opens the portal stream and collects events as they arrive.
function stream(port) {
  const events = [], waiters = [];
  const req = request({ host: '127.0.0.1', port, path: '/api/stream' }, res => {
    let buffer = '';
    res.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index); buffer = buffer.slice(index + 2);
        const event = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
        if (event && data) { events.push({ event, data: JSON.parse(data), at: Date.now() }); waiters.splice(0).forEach(fn => fn()); }
      }
    });
  });
  req.end();
  const next = (predicate, ms = 3000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stream event not received')), ms);
    const check = () => { const found = events.find(predicate); if (found) { clearTimeout(timer); resolve(found); } else waiters.push(check); };
    check();
  });
  return { events, next, close: () => req.destroy() };
}

test('portal streams real ARM changes and gateway hops as they happen', async t => {
  const store = new ResourceStore(), flow = createFlowRecorder();
  const runtime = createEmulatorRuntime({ store, flow });
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  const backend = createServer((req, res) => setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, 120));
  const gateway = createApiManagementRouterServer(runtime.apiManagementRouter);
  const portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
  const ports = { arm: await listen(arm), backend: await listen(backend), gateway: await listen(gateway), portal: await listen(portal) };
  const live = stream(ports.portal);
  t.after(async () => { live.close(); for (const server of [arm, backend, gateway, portal]) { server.closeAllConnections(); await new Promise(done => server.close(done)); } await runtime.dispose?.(); });
  await live.next(item => item.event === 'snapshot');

  const armCall = (path, body) => fetch(`http://127.0.0.1:${ports.arm}${path}`, { method: 'PUT', headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const rg = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo';
  await armCall(`${rg}?api-version=2021-04-01`, { location: 'swedencentral' });
  const written = Date.now();
  await armCall(`${rg}/providers/Microsoft.ApiManagement/service/gw1?api-version=2024-05-01`, { location: 'swedencentral', sku: { name: 'BasicV2', capacity: 1 }, properties: { publisherEmail: 'a@b.c', publisherName: 'x' } });
  const changed = await live.next(item => item.event === 'snapshot' && item.data.groups.some(group => group.resources.some(resource => resource.name === 'gw1')));
  const service = changed.data.groups.find(group => group.name === 'demo').resources.find(resource => resource.name === 'gw1');
  assert.equal(service.id, `${rg}/providers/Microsoft.ApiManagement/service/gw1`);
  assert.deepEqual(service.hosts, ['gw1.azure-api.net']);
  assert.ok(changed.at - written < 1000, 'the ARM change is pushed promptly');

  await armCall(`${rg}/providers/Microsoft.ApiManagement/service/gw1/apis/api1?api-version=2024-05-01`, { properties: { displayName: 'A', path: 'a', protocols: ['https'], serviceUrl: `http://127.0.0.1:${ports.backend}`, subscriptionRequired: false } });
  await armCall(`${rg}/providers/Microsoft.ApiManagement/service/gw1/apis/api1/operations/get?api-version=2024-05-01`, { properties: { displayName: 'G', method: 'GET', urlTemplate: '/*' } });
  const sent = Date.now();
  const call = new Promise(done => request({ host: '127.0.0.1', port: ports.gateway, path: '/a/thing', headers: { host: 'gw1.azure-api.net' } }, res => { res.resume(); res.on('end', done); }).end());
  const started = await live.next(item => item.event === 'hop' && item.data.phase === 'start' && item.data.to === `127.0.0.1:${ports.backend}`);
  assert.ok(started.at - sent < 100, `the in-flight call is pushed before the backend answers (${started.at - sent} ms)`);
  await call;
  const finished = await live.next(item => item.event === 'hop' && item.data.id === started.data.id && item.data.status === 200);
  assert.equal(finished.data.from, 'gw1.azure-api.net');
  assert.ok(finished.data.ms >= 100, 'the hop carries its measured latency');
  const inbound = await live.next(item => item.event === 'hop' && item.data.kind === 'client-gateway' && item.data.status === 200);
  assert.equal(inbound.data.to, 'gw1.azure-api.net');

  const detail = await (await fetch(`http://127.0.0.1:${ports.portal}/api/resource?id=${encodeURIComponent(service.id)}`)).json();
  assert.equal(detail.resource.id, service.id);
  assert.ok(detail.history.some(item => /service\/write$/i.test(item.operation)));
  assert.ok(detail.hops.some(hop => hop.from === 'gw1.azure-api.net'));
  const network = `${rg}/providers/Microsoft.Network/virtualNetworks/net`;
  await armCall(`${network}?api-version=2023-09-01`, { location: 'swedencentral', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'app', properties: { addressPrefix: '10.0.0.0/24' } }] } });
  const { resource } = await (await fetch(`http://127.0.0.1:${ports.portal}/api/resource?id=${encodeURIComponent(network)}`)).json();
  assert.deepEqual(resource.properties.subnets.map(item => item.name), ['app']);
});

test('imported state that a security rule cannot read is reported, and the open stream goes on', async t => {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store });
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  const portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore });
  const origin = `http://127.0.0.1:${await listen(arm)}`, port = await listen(portal), live = stream(port), headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  t.after(async () => { live.close(); for (const server of [arm, portal]) { server.closeAllConnections(); await new Promise(done => server.close(done)); } await runtime.dispose?.(); });
  await live.next(item => item.event === 'snapshot');
  const rg = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo', id = name => `${rg}/providers/Microsoft.Network/networkSecurityGroups/${name}`;
  const send = async (method, path, body) => { const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body) }); const text = await response.text(); assert.ok(response.ok, text); return text && JSON.parse(text); };
  await send('PUT', `${rg}?api-version=2021-04-01`, { location: 'eastus' });
  const state = await send('GET', '/_globalstack/state');
  state.resources = Object.entries({ bare: [{ name: 'x' }], empty: [], shapeless: {} }).map(([name, securityRules]) => ({ key: id(name).toLowerCase(),
    value: { id: id(name), name, type: 'Microsoft.Network/networkSecurityGroups', location: 'eastus', apiVersion: '2024-05-01', properties: { securityRules } } }));
  await send('PUT', '/_globalstack/state', state);
  const properties = { allowSharedKeyAccess: false, minimumTlsVersion: 'TLS1_2' };
  await send('PUT', `${rg}/providers/Microsoft.Storage/storageAccounts/afterimport?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties });
  const { findings } = await (await fetch(`http://127.0.0.1:${port}/api/check`)).json();
  await live.next(item => item.event === 'snapshot' && JSON.stringify(item.data.groups).includes('afterimport'));
  assert.deepEqual(findings.map(({ resourceId, ruleId, severity }) => [resourceId, ruleId, severity]), ['bare', 'shapeless'].map(name => [id(name), 'resource.not-checked', 'high']));
  assert.deepEqual((await send('GET', '/_globalstack/check')).findings.map(finding => finding.ruleId), ['resource.not-checked', 'resource.not-checked']);
});

test('a workload call has no duplicate client hop, while repeated client calls remain distinct', async t => {
  const { createContainerAppRouter } = await import('../../azure-data-plane/src/container-app-router.mjs');
  const { tagNetworkOrigin } = await import('../../azure-data-plane/src/private-link-access.mjs');
  const { recordOnFinish } = await import('../../azure-data-plane/src/flow-recorder.mjs');
  const flow = createFlowRecorder();
  const handler = createContainerAppRouter({ store: new ResourceStore(), flow }).handler();
  let first = true;
  const server = createServer((req, res) => {
    if (first) {
      first = false;
      tagNetworkOrigin(req, '/subscriptions/test/resourceGroups/demo/providers/Microsoft.Web/sites/worker');
      recordOnFinish(flow, res, { from: 'worker', to: 'scanner', path: req.url, method: req.method });
    }
    return handler(req, res);
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (let i = 0; i < 3; i++) {
    const response = await fetch(`http://127.0.0.1:${port}/scan`, { method: 'POST' });
    assert.equal(response.status, 404);
    await response.text();
  }
  assert.deepEqual(flow.list().map(hop => hop.from), ['worker', 'client', 'client']);
});
