import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';
import { createPolicyRuntime } from '../../azure-data-plane/src/apim-policy.mjs';
import { createContainerAppRouter } from '../../azure-data-plane/src/container-app-router.mjs';
import { createEdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { setOutboundPolicy } from '../../azure-data-plane/src/outbound-policy.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';

const gatewayHost = 'gw.azure-api.net';

async function listen(t, server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}
const backend = (t, status = 200) => listen(t, createServer((req, res) => { req.resume(); res.writeHead(status, { 'content-type': 'application/json' }).end('{}'); }));
const broken = t => listen(t, createServer(req => req.socket.destroy()));

function send(port, host, path, { body, leaveAfter, headers } = {}) {
  return new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers: { host, accept: 'application/json, text/event-stream', ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}), ...headers } }, res => {
      if (leaveAfter === 'headers') return req.destroy();
      res.resume().on('end', () => resolve(res.statusCode));
    });
    req.on('close', () => resolve(0)).on('error', () => {}).end(body);
    if (Number.isInteger(leaveAfter)) setTimeout(() => req.destroy(), leaveAfter);
  });
}

async function setup(t, options = {}) {
  const flow = createFlowRecorder(), router = createApiManagementRouter({ flow, ...options });
  router.registerService({ serviceName: 'gw' });
  const api = (id, properties, method) => {
    router.registerApi({ serviceName: 'gw', apiId: id, properties: { path: id, subscriptionRequired: false, ...properties } });
    if (method) router.registerOperation({ serviceName: 'gw', apiId: id, operationId: `${id}-op`, properties: { method, urlTemplate: '/*' } });
  };
  const child = (name, properties) => router.registerChild({ serviceName: 'gw', typePath: `service/gw/backends/${name}`, resourceId: `/x/backends/${name}`, properties });
  const port = await listen(t, createApiManagementRouterServer(router));
  const covers = (source, target) => flow.coveredFrom(source, target) < Infinity;
  // Everything recorded and finished, in the order in which it began.
  const hops = async from => {
    for (let left = 300; flow.running().length; left -= 1) { assert.ok(left > 0, JSON.stringify(flow.running())); await new Promise(resolve => setTimeout(resolve, 10)); }
    return flow.list().filter(hop => hop.from === from).sort((a, b) => a.id.slice(1) - b.id.slice(1)).map(hop => [hop.to, hop.method, hop.status]);
  };
  return { flow, router, api, child, port, covers, hops };
}

test('every attempt of a gateway is recorded with its own status', async t => {
  const { router, api, child, port, covers, hops } = await setup(t);
  const [first, second] = [`127.0.0.1:${await backend(t, 503)}`, `127.0.0.1:${await backend(t)}`];
  api('ai', { serviceUrl: `http://${first}` }, 'POST');
  child('primary', { url: `http://${first}`, protocol: 'http', circuitBreaker: { rules: [{ name: 'b', failureCondition: { count: 1, interval: 'PT10S', statusCodeRanges: [{ min: 500, max: 599 }] }, tripDuration: 'PT1M' }] } });
  child('spill', { url: `http://${second}`, protocol: 'http' });
  child('pool', { type: 'Pool', pool: { services: [{ id: '/x/backends/primary', priority: 1, weight: 1 }, { id: '/x/backends/spill', priority: 2, weight: 1 }] } });
  router.registerPolicy({ serviceName: 'gw', apiId: 'ai', xml: `<policies><inbound><set-backend-service backend-id="pool" /></inbound><backend>
    <retry condition="@(context.Response.StatusCode &gt;= 500)" count="2" interval="1" first-fast-retry="true"><forward-request buffer-request-body="true" /></retry></backend><outbound/><on-error/></policies>` });
  assert.equal(await send(port, gatewayHost, '/ai/x', { body: '{}' }), 200);
  assert.deepEqual(await hops(gatewayHost), [[first, 'POST', 503], [second, 'POST', 200]]);
  assert.deepEqual([[gatewayHost, second], [`${gatewayHost}:443`, second], ['client', gatewayHost], ['gwx.azure-api.net', second], ['client', 'gwx.azure-api.net'], ['client', 'gw.westus2.azure-api.net'], [gatewayHost, 'api.example.com']]
    .map(pair => covers(...pair)), [true, true, true, false, false, false, false]);
});

test('calls that policies and tools make inside a gateway are recorded, also when they fail', async t => {
  const { router, api, child, port, hops } = await setup(t);
  const [safe, down, main] = [`127.0.0.1:${await backend(t)}`, `127.0.0.1:${await broken(t)}`, `127.0.0.1:${await backend(t)}`];
  for (const [name, host] of [['safe', safe], ['down', down]]) {
    child(name, { url: `http://${host}`, protocol: 'http' });
    api(name, { serviceUrl: `http://${main}` }, 'POST');
    router.registerPolicy({ serviceName: 'gw', apiId: name, xml: `<policies><inbound><llm-content-safety backend-id="${name}" shield-prompt="true" /></inbound><backend/><outbound/><on-error/></policies>` });
    await send(port, gatewayHost, `/${name}/x`, { body: '{"messages":[{"role":"user","content":"hello"}]}' });
  }
  const calls = await hops(gatewayHost);
  assert.deepEqual(calls.filter(([to]) => to === safe).slice(0, 1), [[safe, 'POST', 200]]);
  assert.deepEqual(calls.filter(([to]) => to === down).slice(0, 1), [[down, 'POST', 502]]);

  api('any', { serviceUrl: `http://${main}` }, '*');
  api('lost', { serviceUrl: `http://${down}` }, 'GET');
  for (const id of ['any', 'lost']) {
    api(`${id}-mcp`, { type: 'mcp', mcpTools: [{ name: 'tool', operationId: `${id}-op` }] });
    await send(port, gatewayHost, `/${id}-mcp/mcp`, { body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tool","arguments":{}}}' });
  }
  assert.deepEqual((await hops(gatewayHost)).slice(calls.length), [[main, 'GET', 200], [down, 'GET', 502]]);
});

test('WebSocket handshakes on a gateway are recorded when they succeed, are refused and fail', async t => {
  const { router, api, port, hops } = await setup(t);
  const accepting = createServer(), sockets = new WebSocketServer({ server: accepting });
  t.after(() => sockets.close());
  const [good, refusing, down] = [`127.0.0.1:${await listen(t, accepting)}`, `127.0.0.1:${await backend(t, 403)}`, `127.0.0.1:${await broken(t)}`];
  for (const [id, host] of [['good', good], ['refusing', refusing], ['down', down], ['closed', good]]) api(id, { type: 'websocket', protocols: ['wss'], serviceUrl: `ws://${host}/s` });
  router.registerPolicy({ serviceName: 'gw', apiId: 'closed', xml: '<policies><inbound><return-response><set-status code="401" /></return-response></inbound><backend/><outbound/><on-error/></policies>' });
  for (const id of ['good', 'refusing', 'down', 'closed', 'absent']) {
    await new Promise(resolve => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/${id}`, { headers: { host: gatewayHost } });
      socket.on('open', () => socket.close()).on('close', resolve).on('error', () => {});
    });
  }
  assert.deepEqual(await hops('client'), [101, 403, 502, 401, 404].map(status => [gatewayHost, 'GET', status]));
  assert.deepEqual(await hops(gatewayHost), [[good, 'GET', 101], [refusing, 'GET', 403], [down, 'GET', 502]]);
});

test('a backend that also serves signing keys is not covered, because key requests are not recorded', async t => {
  const { router, api, port, covers } = await setup(t);
  api('jwt', { serviceUrl: 'https://127.0.0.1:1' }, 'GET');
  router.registerPolicy({ serviceName: 'gw', apiId: 'jwt', xml: '<policies><inbound><validate-jwt header-name="Authorization"><openid-config url="https://127.0.0.1:1/openid" /></validate-jwt></inbound><backend/><outbound/><on-error/></policies>' });
  assert.equal(covers(gatewayHost, '127.0.0.1:1'), true);
  await send(port, gatewayHost, '/jwt/x', { headers: { authorization: 'x' } });
  assert.equal(covers(gatewayHost, '127.0.0.1:1'), false);
});

test('hosts that a signing key request is redirected to are not covered either', async t => {
  const hosts = ['127.0.0.2', '127.0.0.3', '127.0.0.4'], asked = [];
  const previous = setOutboundPolicy({ fetch: async (url, init) => {
    asked.push(new URL(url).hostname); assert.equal(init.redirect, 'manual');
    const next = hosts[hosts.indexOf(new URL(url).hostname) + 1];
    return next ? new Response(null, { status: 302, headers: { location: `https://${next}/openid` } }) : new Response('{}');
  } });
  t.after(() => setOutboundPolicy(previous));
  const { router, api, port, covers } = await setup(t);
  for (const host of [...hosts, '127.0.0.5']) api(`a${host}`, { serviceUrl: `https://${host}` });
  api('jwt', { serviceUrl: 'https://127.0.0.6' }, 'GET');
  router.registerPolicy({ serviceName: 'gw', apiId: 'jwt', xml: `<policies><inbound><validate-jwt header-name="Authorization"><openid-config url="https://${hosts[0]}/openid" /></validate-jwt></inbound><backend/><outbound/><on-error/></policies>` });
  await send(port, gatewayHost, '/jwt/x', { headers: { authorization: 'Bearer a.b.c' } });
  assert.deepEqual(asked, hosts);
  assert.deepEqual([...hosts, '127.0.0.5'].map(host => covers(gatewayHost, host)), [false, false, false, true]);
});

test('a signing key request is not redirected to an address that is not on the web', async t => {
  const asked = [], previous = setOutboundPolicy({ fetch: async url => {
    asked.push(url); return new Response(null, { status: 302, headers: { location: 'data:application/json,{}' } });
  } });
  t.after(() => setOutboundPolicy(previous));
  const { router, api, port } = await setup(t);
  api('jwt', { serviceUrl: 'https://127.0.0.6' }, 'GET');
  router.registerPolicy({ serviceName: 'gw', apiId: 'jwt', xml: '<policies><inbound><validate-jwt header-name="Authorization"><openid-config url="https://127.0.0.2/openid" /></validate-jwt></inbound><backend/><outbound/><on-error/></policies>' });
  await send(port, gatewayHost, '/jwt/x', { headers: { authorization: 'Bearer a.b.c' } });
  assert.deepEqual(asked, ['https://127.0.0.2/openid']);
});

test('a call whose client leaves is finished', async t => {
  // The policy takes longer than the client waits, so the backend call begins after the client has left.
  const runtime = createPolicyRuntime(), slow = async (...args) => { await new Promise(resolve => setTimeout(resolve, 60)); return runtime(...args); };
  const { flow, api, port, hops } = await setup(t, { policyRuntime: Object.assign(slow, runtime) });
  const target = await backend(t);
  api('slow', { serviceUrl: `http://127.0.0.1:${target}` }, 'GET');
  for (let index = 0; index < 5; index += 1) await send(port, gatewayHost, '/slow/x', { leaveAfter: 20 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual((await hops(gatewayHost)).map(([, , status]) => status), [0, 0, 0, 0, 0]);

  const size = 50 << 20, origin = await listen(t, createServer((_req, res) => res.writeHead(200, { 'content-length': size }).end(Buffer.alloc(size))));
  const edge = createEdgeRouter({ flow });
  edge.registerEndpoint({ endpointName: 'e', hostName: 'e.azurefd.net', kind: 'frontdoor', proxyMode: 'http-forward', origins: [{ name: 'o', hostName: '127.0.0.1', httpPort: origin }] });
  const edgePort = await listen(t, createServer(edge.handler()));
  for (let index = 0; index < 3; index += 1) await send(edgePort, 'e.azurefd.net', '/big', { leaveAfter: 'headers' });
  assert.deepEqual(await hops('e.azurefd.net'), Array(3).fill(['127.0.0.1', 'GET', 0]));
});

test('edge endpoints and container apps cover their own hosts only', () => {
  const flow = createFlowRecorder(), covers = (source, target) => flow.coveredFrom(source, target) < Infinity;
  const edge = createEdgeRouter({ flow }), origins = [{ name: 'o', hostName: 'origin.example.com', httpPort: 80 }];
  // Only an endpoint of a Kubernetes cluster forwards here. The other one never calls its origin.
  edge.registerEndpoint({ endpointName: 'e', hostName: 'e.azurefd.net', kind: 'aks-ingress', proxyMode: 'http-forward', origins });
  edge.registerEndpoint({ endpointName: 'f', hostName: 'f.azurefd.net', kind: 'frontdoor', origins });
  const apps = createContainerAppRouter({ flow });
  apps.sync({ id: '/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/shop/providers/Microsoft.App/containerApps/web', name: 'web', type: 'Microsoft.App/containerApps', properties: { configuration: { ingress: { fqdn: 'web.shop.globalstack.local' } } } });
  for (const [source, target, expected] of [['client', 'e.azurefd.net', true], ['client', 'e.azurefd.net:443', true], ['client', 'x.azurefd.net', false], ['e.azurefd.net', 'origin.example.com', true], ['client', 'f.azurefd.net', true], ['f.azurefd.net', 'origin.example.com', false],
    ['e.azurefd.net', 'other.example.com', false], ['x.azurefd.net', 'origin.example.com', false], ['client', 'web.shop.globalstack.local', true], ['client', 'api.shop.globalstack.local', false],
    ['web.shop.globalstack.local', 'e.azurefd.net', false]]) assert.equal(covers(source, target), expected, `${source} ${target}`);
});

test('a gateway is covered from its last new URL, and registering it again unchanged keeps the time', async t => {
  const { flow, router, api, child } = await setup(t), from = host => flow.coveredFrom(gatewayHost, host);
  const change = async run => { await new Promise(resolve => setTimeout(resolve, 5)); const before = from('one.example.com'); run(); return from('one.example.com') - before; };
  const one = { serviceUrl: 'https://one.example.com' }, two = { url: 'https://two.example.com' };
  api('a', one);
  assert.ok(await change(() => child('b', two)) > 0);
  assert.equal(await change(() => { api('a', one); child('b', two); router.registerService({ serviceName: 'gw' }); }), 0);
  assert.equal(from('two.example.com'), from('one.example.com'));
  assert.ok(await change(() => { api('a', { serviceUrl: 'https://three.example.com' }); assert.equal(from('one.example.com'), Infinity); api('a', one); }) > 0);
  router.unregisterService('gw');
  assert.equal(flow.coveredFrom('client', gatewayHost), Infinity);
  // An API can arrive before its service, whose gateway answers only from then on.
  api('a', one);
  await new Promise(resolve => setTimeout(resolve, 5));
  const deployed = flow.now();
  router.registerService({ serviceName: 'gw' });
  assert.ok(flow.coveredFrom('client', gatewayHost) >= deployed);
});

test('a request is recorded however it writes the host and the path', async t => {
  const target = await listen(t, createServer((req, res) => res.end()));
  const { flow, api, port, hops } = await setup(t);
  api('a', { serviceUrl: `http://127.0.0.1:${target}` }, 'GET');
  const edge = createEdgeRouter({ flow }), apps = createContainerAppRouter({ flow }), web = 'web.shop.globalstack.local';
  edge.registerEndpoint({ endpointName: 'e', hostName: 'e.azurefd.net', kind: 'aks-ingress', proxyMode: 'http-forward', origins: [{ name: 'o', hostName: '127.0.0.1', httpPort: target }] });
  const edgePort = await listen(t, createServer(edge.handler())), appPort = await listen(t, createServer(apps.handler()));
  const paths = async (host, to) => { await hops('client'); return flow.list().filter(hop => hop.from === host && hop.to === to).map(hop => hop.path); };
  for (const [to, host] of [[port, gatewayHost], [edgePort, 'e.azurefd.net'], [appPort, web]]) {
    for (const [name, path] of [[host, `http://${host}/a/x`], [host, '//a/x'], [host, '/b/../a/x'], [`${host.toUpperCase()}.`, '/a/x']]) {
      await new Promise(resolve => request({ host: '127.0.0.1', port: to, path, headers: { host: name } }, res => res.resume().on('end', resolve)).end());
    }
    assert.deepEqual(await paths('client', host), ['/a/x', '//a/x', '/a/x', '/a/x'], host);
  }
  assert.deepEqual(await paths('e.azurefd.net', '127.0.0.1'), ['/a/x', '//a/x', '/a/x']);
});

test('edge endpoints and container apps are covered from their last change, and not again when nothing changed', async () => {
  const flow = createFlowRecorder(), edge = createEdgeRouter({ flow }), apps = createContainerAppRouter({ flow });
  const id = '/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/shop/providers/Microsoft.App/containerApps/web';
  const deploy = async (hostName, fqdn) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    edge.registerEndpoint({ endpointName: 'e', hostName: 'e.azurefd.net', kind: 'aks-ingress', proxyMode: 'http-forward', origins: [{ name: 'o', hostName, httpPort: 80 }] });
    apps.sync({ id, name: 'web', type: 'Microsoft.App/containerApps', properties: { configuration: { ingress: { fqdn } } } });
    return [flow.coveredFrom('e.azurefd.net', hostName), flow.coveredFrom('client', fqdn)];
  };
  const first = await deploy('one.example.com', 'one.globalstack.local');
  assert.deepEqual(await deploy('one.example.com', 'one.globalstack.local'), first);
  const second = await deploy('two.example.com', 'two.globalstack.local');
  assert.ok(second.every((since, index) => since > first[index] && since < Infinity));
  apps.remove({ id });
  assert.equal(flow.coveredFrom('client', 'two.globalstack.local'), Infinity);
});

test('the runtime covers system topics and function apps while they are deployed', async t => {
  const flow = createFlowRecorder(), store = new ResourceStore(), runtime = createEmulatorRuntime({ store, flow });
  t.after(() => runtime.dispose());
  const covered = () => flow.coveredFrom('events.eventgrid.azure.net', 'worker.azurewebsites.net') < Infinity;
  const resource = (provider, typePath, type, name) => ({ store, providerRoute: { subscriptionId: '11111111-1111-4111-8111-111111111111', resourceGroupName: 'shop', providerNamespace: provider, typePath: `${typePath}/${name}` }, resourceType: `${provider}/${type}`,
    resource: { id: `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/shop/providers/${provider}/${type}/${name}`, name, type: `${provider}/${type}`, kind: 'functionapp', properties: {} } });
  const topic = resource('Microsoft.EventGrid', 'systemTopics', 'systemTopics', 'events'), site = resource('Microsoft.Web', 'sites', 'sites', 'worker');
  runtime.syncResource(topic);
  assert.equal(covered(), false);
  runtime.syncResource(site);
  assert.equal(covered(), true);
  const from = () => flow.coveredFrom('events.eventgrid.azure.net', 'worker.azurewebsites.net'), first = from();
  for (const part of [site, topic]) {
    await new Promise(resolve => setTimeout(resolve, 5));
    runtime.syncResource(part);
    assert.equal(from(), first);
  }
  runtime.unsyncResource(topic);
  runtime.syncResource(topic);
  assert.ok(from() > first);
  runtime.unsyncResource(topic);
  assert.equal(covered(), false);
});
