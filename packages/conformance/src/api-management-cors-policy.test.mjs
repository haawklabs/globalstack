import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';
import { compilePolicy, evaluateCors, PolicyError, policyValidationError } from '../../azure-data-plane/src/apim-policy.mjs';

// Replays the cors policy capture (Consumption tier, 2026-12-08) against the local gateway.
const capture = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/apim-cors-policy.json', import.meta.url), 'utf8'));
const service = capture.gatewayHost.split('.')[0];
// Azure expands '*' in expose-headers to the response's own header names; the local gateway rejects it.
const localOnlyUnsupported = new Set(['G']);
const backendBody = JSON.stringify({ backend: true });

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}
function send(port, { method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: capture.gatewayHost, ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end(body);
  });
}
const corsHeaders = headers => Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith('access-control-') || name === 'vary'));

for (const variant of capture.variants) {
  test(`cors capture ${variant.name}: ${variant.description}`, async t => {
    const backendPort = await listen(createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json', vary: 'Accept-Encoding', 'content-length': Buffer.byteLength(backendBody) });
      res.end(req.method === 'HEAD' ? undefined : backendBody);
    }), t);
    const router = createApiManagementRouter();
    router.registerService({ serviceName: service });
    router.registerApi({ serviceName: service, apiId: 'echo', properties: { path: 'echo', serviceUrl: `http://127.0.0.1:${backendPort}`, subscriptionRequired: Boolean(variant.subscriptionRequired) } });
    router.registerOperation({ serviceName: service, apiId: 'echo', operationId: 'get', properties: { method: 'GET', urlTemplate: '/get' } });
    if (variant.optionsOperation) router.registerOperation({ serviceName: service, apiId: 'echo', operationId: 'opt', properties: { method: 'OPTIONS', urlTemplate: '/get' } });
    const exposeAll = localOnlyUnsupported.has(variant.name);
    const scopes = { service: {}, api: { apiId: 'echo' }, operation: { apiId: 'echo', operationId: 'get' } };
    for (const [scope, xml] of Object.entries(variant.policies)) {
      if (exposeAll) assert.throws(() => compilePolicy(xml), error => error instanceof PolicyError && /expose-headers/.test(error.message));
      router.registerPolicy({ serviceName: service, ...scopes[scope], xml: exposeAll ? xml.replace(/<expose-headers>.*<\/expose-headers>/, '') : xml });
    }
    // The bare handler: the emulator's own Origin guard (tested below) sits in front of it and is not part of Azure's behavior.
    const port = await listen(createServer(router.handler()), t);
    for (const { name, request: sent, response: expected } of variant.requests) {
      const actual = await send(port, sent);
      assert.equal(actual.status, expected.status, `${name} status`);
      const wanted = corsHeaders(expected.headers);
      if (exposeAll) delete wanted['access-control-expose-headers'];
      assert.deepEqual(corsHeaders(actual.headers), wanted, `${name} headers`);
      if (expected.headers['www-authenticate']) assert.equal(actual.headers['www-authenticate'], expected.headers['www-authenticate'], `${name} challenge`);
      if (sent.method === 'HEAD') continue;
      if (expected.source === 'backend') assert.equal(actual.body, backendBody, `${name} reaches the backend`);
      else if (expected.body.startsWith('{')) assert.deepEqual(JSON.parse(actual.body), JSON.parse(expected.body), `${name} body`);
      else assert.equal(actual.body, expected.body, `${name} body`);
    }
  });
}

test('cors policy validation matches the captured management errors', () => {
  // Azure accepts these; the local gateway refuses them by name instead of ignoring part of the policy.
  const localOnly = { 'in-choose': /not supported by the local gateway/, 'cred-expression': /policy expression in 'allow-credentials'/ };
  for (const item of capture.validation) {
    if (localOnly[item.name]) {
      assert.equal(item.status, 200);
      assert.throws(() => compilePolicy(item.policy), error => error instanceof PolicyError && !error.azure && localOnly[item.name].test(error.message), item.name);
      continue;
    }
    if (item.status === 200) { assert.doesNotThrow(() => compilePolicy(item.policy), item.name); continue; }
    let error;
    try { compilePolicy(item.policy); } catch (caught) { error = caught; }
    assert.ok(error instanceof PolicyError, `${item.name} is rejected`);
    const body = policyValidationError(item.policy, error);
    // Azure appends a list of expected elements that depends on its schema position.
    if (item.name === 'unknown-child') {
      assert.ok(item.body.error.details[0].message.startsWith(body.details[0].message), item.name);
      body.details[0].message = item.body.error.details[0].message;
    }
    assert.deepEqual(body, item.body.error, item.name);
  }
});

test('cors compiles the documented shape and keeps unsupported parts explicit', () => {
  const wrap = cors => `<policies><inbound><base />${cors}</inbound></policies>`;
  const [policy] = compilePolicy(wrap(`<cors allow-credentials="false"><allowed-origins><origin>*</origin></allowed-origins>
    <allowed-methods><method>GET</method><method>OPTIONS</method></allowed-methods><allowed-headers><header>*</header></allowed-headers>
    <expose-headers><header>X-Served-By</header></expose-headers></cors>`)).inbound.filter(item => item.kind === 'cors');
  assert.deepEqual(policy, { kind: 'cors', credentials: false, terminate: true, origins: null, methods: ['GET', 'OPTIONS'], headers: ['*'], expose: ['X-Served-By'], maxAge: 0 });
  const origins = '<allowed-origins><origin>https://app.example.com</origin></allowed-origins>';
  for (const [cors, pattern] of [
    [`<cors>${origins}<allowed-methods><method>@("GET")</method></allowed-methods></cors>`, /policy expression in 'method'/],
    [`<cors>${origins}<allowed-methods preflight-result-max-age="@(60)"><method>GET</method></allowed-methods></cors>`, /policy expression in 'preflight-result-max-age'/],
    [`<cors>${origins}<allowed-headers><header>*</header><header>x-a</header></allowed-headers></cors>`, /'\*' header together with other headers/],
    [`<cors>${origins}${origins}</cors>`, /repeated 'allowed-origins'/],
    [`<choose><when condition="@(context.Api.Id == &quot;echo&quot;)"><cors>${origins}</cors></when></choose>`, /direct child of inbound/],
  ]) assert.throws(() => compilePolicy(wrap(cors)), error => error instanceof PolicyError && pattern.test(error.message));
  assert.equal(evaluateCors([policy], { method: 'GET', headers: {} }), null);
  assert.equal(evaluateCors([], { method: 'GET', headers: { origin: 'https://app.example.com' } }), null);
});

test('the emulator Origin guard still runs before the cors policy', async t => {
  const router = createApiManagementRouter();
  router.registerService({ serviceName: service });
  router.registerApi({ serviceName: service, apiId: 'echo', properties: { path: 'echo', serviceUrl: 'http://127.0.0.1:9', subscriptionRequired: false } });
  router.registerPolicy({ serviceName: service, apiId: 'echo', xml: '<policies><inbound><cors><allowed-origins><origin>*</origin></allowed-origins><allowed-methods><method>GET</method></allowed-methods></cors></inbound></policies>' });
  const port = await listen(createApiManagementRouterServer(router), t);
  const preflight = origin => send(port, { method: 'OPTIONS', path: '/echo/get', headers: { origin, 'access-control-request-method': 'GET' } });
  const local = await preflight('http://localhost:5173');
  assert.equal(local.status, 200);
  assert.equal(local.headers['access-control-allow-origin'], '*');
  const remote = await preflight('https://app.example.com');
  assert.equal(remote.status, 403);
  assert.equal(JSON.parse(remote.body).error.code, 'OriginNotAllowed');
});
