import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';
import { createEventGridRouter, createEventGridRouterServer } from '../../azure-data-plane/src/event-grid-router.mjs';
import { createOutboundPolicy, outboundSettings, setOutboundPolicy } from '../../azure-data-plane/src/outbound-policy.mjs';
import { createWorkflowRunner } from '../../azure-data-plane/src/workflow-runner.mjs';
import { dataFactoryFixture } from './support/data-factory-fixture.mjs';

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}

// A local server that stands for a destination, and a second one that stands for the grader listener.
async function destinations(t) {
  const hits = [], graderHits = [];
  const record = into => async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    into.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"received":true}');
  };
  return { hits, graderHits, port: await listen(createServer(record(hits)), t), graderPort: await listen(createServer(record(graderHits)), t) };
}

function usePolicy(t, value, graderPort) {
  const lines = [];
  const policy = createOutboundPolicy({ ...outboundSettings({ GLOBALSTACK_OUTBOUND: value }), graderPorts: () => [graderPort], log: line => lines.push(line) });
  const previous = setOutboundPolicy(policy);
  t.after(async () => { setOutboundPolicy(previous); await policy.close(); });
  return { policy, lines };
}

function exchange(port, method, path, { host, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('Test request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

test('Event Grid delivers to an allowed loopback webhook and drops a refused one as a failed delivery', async t => {
  const { hits, graderHits, port, graderPort } = await destinations(t);
  const { policy, lines } = usePolicy(t, 'open', graderPort);
  const router = createEventGridRouter();
  router.registerTopic({ topicName: 'orders', key1: 'topic-key' });
  router.registerSubscription({ topicName: 'orders', subscriptionName: 'to-grader', destination: { endpointType: 'WebHook', properties: { endpointUrl: `http://127.0.0.1:${graderPort}/grader/v1/reset?code=secret` } } });
  router.registerSubscription({ topicName: 'orders', subscriptionName: 'to-metadata', destination: { endpointType: 'WebHook', properties: { endpointUrl: 'http://169.254.169.254/metadata/identity' } } });
  router.registerSubscription({ topicName: 'orders', subscriptionName: 'to-hook', destination: { endpointType: 'WebHook', properties: { endpointUrl: `http://127.0.0.1:${port}/hook` } } });
  const gridPort = await listen(createEventGridRouterServer(router), t);
  const event = [{ id: '1', subject: 'orders/1', eventType: 'Order.Created', eventTime: '2026-01-01T00:00:00Z', dataVersion: '1', data: { total: 3 } }];
  const published = await exchange(gridPort, 'POST', '/api/events?api-version=2018-01-01', { host: 'orders.eastus-1.eventgrid.azure.net', body: JSON.stringify(event),
    headers: { 'aeg-sas-key': 'topic-key', 'content-type': 'application/json' } });
  assert.equal(published.status, 200, published.text);
  assert.deepEqual(hits.map(hit => [hit.method, hit.url]), [['POST', '/hook']]);
  assert.equal(JSON.parse(hits[0].body)[0].id, '1');
  assert.equal(graderHits.length, 0);
  assert.deepEqual(policy.summary().refused, { count: 2, byFeature: { eventGrid: 2 } });
  assert.deepEqual(lines, [
    `[globalstack] outbound: refused eventGrid call of topics/orders/eventSubscriptions/to-grader to 127.0.0.1:${graderPort} (grader listener)`,
    '[globalstack] outbound: refused eventGrid call of topics/orders/eventSubscriptions/to-metadata to 169.254.169.254:80 (link-local or metadata address)',
  ]);
});

test('a Logic Apps Http action reaches loopback and fails when its destination is refused', async t => {
  const { hits, port } = await destinations(t);
  const { policy, lines } = usePolicy(t, 'local', 1);
  const runner = createWorkflowRunner();
  const workflow = uri => ({ definition: { triggers: { manual: { type: 'Request', kind: 'Http' } },
    actions: { Call: { type: 'Http', inputs: { method: 'POST', uri, body: { order: 7 } } } } } });
  runner.registerWorkflow({ workflowName: 'allowed', properties: workflow(`http://127.0.0.1:${port}/orders?sig=secret`) });
  runner.registerWorkflow({ workflowName: 'refused', properties: workflow('http://10.1.2.3:8080/orders?sig=secret') });
  const allowed = (await runner.invoke({ workflowName: 'allowed', triggerName: 'manual', body: {} })).body;
  assert.equal(allowed.status, 'Succeeded', JSON.stringify(allowed.error));
  assert.equal(allowed.actions[0].outputs.statusCode, 200);
  assert.deepEqual(hits.map(hit => [hit.method, hit.url, hit.body]), [['POST', '/orders?sig=secret', '{"order":7}']]);
  const refused = (await runner.invoke({ workflowName: 'refused', triggerName: 'manual', body: {} })).body;
  assert.equal(refused.status, 'Failed');
  assert.equal(refused.actions[0].status, 'Failed');
  assert.deepEqual(policy.summary().refused.byFeature, { logicApps: 1 });
  assert.deepEqual(lines, ['[globalstack] outbound: refused logicApps call of workflows/refused to 10.1.2.3:8080 (not a local destination)']);
});

test('an API Management backend on loopback is forwarded to and a refused backend answers 502', async t => {
  const { hits, graderHits, port, graderPort } = await destinations(t);
  const { policy, lines } = usePolicy(t, 'open', graderPort);
  const router = createApiManagementRouter();
  router.registerService({ serviceName: 'gateway-test' });
  const api = (apiId, serviceUrl, extra = {}) => {
    router.registerApi({ serviceName: 'gateway-test', apiId, properties: { subscriptionRequired: false, path: apiId, serviceUrl, ...extra } });
    router.registerOperation({ serviceName: 'gateway-test', apiId, operationId: 'all', properties: { method: '*', urlTemplate: '/*' } });
  };
  api('allowed', `http://127.0.0.1:${port}/backend`);
  api('grader', `http://localhost:${graderPort}/grader/v1`);
  api('metadata', 'http://[::ffff:169.254.169.254]/metadata');
  api('decimal', 'http://2852039166/latest');
  const gatewayPort = await listen(createApiManagementRouterServer(router), t);
  const call = path => exchange(gatewayPort, 'GET', path, { host: 'gateway-test.azure-api.net' });
  const ok = await call('/allowed/items?top=1');
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(hits.map(hit => hit.url), ['/backend/items?top=1']);
  for (const path of ['/grader/summary', '/metadata/identity', '/decimal/meta-data']) {
    const response = await call(path);
    assert.equal(response.status, 502, path);
    assert.equal(JSON.parse(response.text).error.code, 'BackendConnectionFailure');
  }
  assert.equal(graderHits.length, 0);
  assert.deepEqual(policy.summary().refused.byFeature, { apiManagement: 3 });
  assert.equal(lines[0], `[globalstack] outbound: refused apiManagement call of service/gateway-test/apis/grader to localhost:${graderPort} (grader listener)`);
  assert.match(lines[1], /apis\/metadata to \[::ffff:a9fe:a9fe\]:80 \(link-local or metadata address\)$/);
  assert.match(lines[2], /apis\/decimal to 169\.254\.169\.254:80 /);
});

test('a Data Factory Web activity reaches loopback and fails with error 2108 when refused', async t => {
  const { hits, port } = await destinations(t);
  const { policy } = usePolicy(t, 'allow:127.0.0.1', 1);
  const { ok, factory, child, runPipeline, activityRuns } = await dataFactoryFixture(t);
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'web'), { properties: { parameters: { url: { type: 'String' } }, activities: [
    { name: 'Call', type: 'WebActivity', typeProperties: { url: '@pipeline().parameters.url', method: 'GET' } }] } });
  const allowed = await runPipeline('adf1', 'web', { url: `http://127.0.0.1:${port}/data` });
  assert.equal(allowed.status, 'Succeeded', allowed.message);
  assert.deepEqual(hits.map(hit => hit.url), ['/data']);
  const refused = await runPipeline('adf1', 'web', { url: 'http://192.0.2.1/data' });
  assert.equal(refused.status, 'Failed');
  assert.equal((await activityRuns('adf1', refused.runId))[0].error.errorCode, '2108');
  assert.deepEqual(policy.summary().refused.byFeature, { dataFactory: 1 });
});

const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const token = 'outbound-test-'.padEnd(40, 'x');

async function start(t, extra) {
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, ...extra } });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  return { ready, stderr: () => stderr };
}

test('an invalid GLOBALSTACK_OUTBOUND stops the start with a message', { timeout: 60000 }, async t => {
  const { ready, stderr } = await start(t, { GLOBALSTACK_OUTBOUND: 'allow:not a host' });
  assert.deepEqual(ready, { type: 'exit', code: 1 });
  assert.match(stderr(), /GLOBALSTACK_OUTBOUND must be "open", "local", "deny" or "allow:"/);
});

test('with the grader interface on, the summary reports the local default', { timeout: 60000 }, async t => {
  const { ready } = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  assert.equal(ready.type, 'ready');
  const summary = await (await fetch(`http://127.0.0.1:${ready.ports.grader}/grader/v1/summary`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.deepEqual(summary.outbound, { mode: 'local', defaulted: true, allow: [], refused: { count: 0, byFeature: {} } });
});
