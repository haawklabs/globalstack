import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';
import { compileCondition, compilePolicy, createPolicyRuntime, PolicyError } from '../../azure-data-plane/src/apim-policy.mjs';
import { evaluateArmExpression } from '../../azure-control-plane/src/server-support.mjs';

// Control-flow policies, policy scopes and gateway hooks used by the AI gateway scenario.
const service = 'ctrl';

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}
function call(port, path, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: `${service}.azure-api.net`, 'content-type': 'application/json', 'content-length': payload.length, ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text); } catch { json = undefined; } resolve({ status: res.statusCode, headers: res.headers, json }); });
    });
    req.on('error', reject); req.end(payload);
  });
}
async function backend(t, name) {
  const state = { hits: [], status: 200 };
  const port = await listen(createServer((req, res) => {
    const chunks = []; req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      state.hits.push({ path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
      res.writeHead(state.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.status === 200 ? { id: `${name}-${state.hits.length}`, choices: [{ message: { role: 'assistant', content: name } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : { error: { code: String(state.status) } }));
    });
  }), t);
  return { url: `http://127.0.0.1:${port}`, state };
}

const apiPolicy = `<policies><inbound><base />
  <set-variable name="model" value="@((string)context.Request.Body.As&lt;JObject&gt;(preserveContent: true)[&quot;model&quot;])" />
  <choose>
    <when condition="@((string)context.Variables[&quot;model&quot;] == &quot;fast&quot;)"><set-variable name="backendId" value="pool" /></when>
    <when condition="@((string)context.Variables[&quot;model&quot;] == &quot;other&quot;)"><set-variable name="backendId" value="other" /></when>
    <otherwise><return-response><set-status code="404" reason="Not Found" /><set-header name="content-type" exists-action="override"><value>application/json</value></set-header><set-body>{"error":{"code":"model_not_found"}}</set-body></return-response></otherwise>
  </choose>
  <set-backend-service backend-id="@((string)context.Variables[&quot;backendId&quot;])" />
  <authentication-managed-identity resource="https://cognitiveservices.azure.com" />
  <rewrite-uri template="/chat/completions?api-version=2024-10-21" />
</inbound>
<backend><retry condition="@(context.Response.StatusCode == 429 || context.Response.StatusCode &gt;= 500)" count="2" interval="1" first-fast-retry="true"><forward-request buffer-request-body="true" /></retry></backend>
<outbound><base /><set-header name="x-correlation-id" exists-action="override"><value>@(context.RequestId.ToString())</value></set-header>
  <set-header name="x-gw-backend" exists-action="override"><value>@((string)context.Variables[&quot;backendId&quot;])</value></set-header></outbound>
<on-error><base /></on-error></policies>`;
const productPolicy = models => `<policies><inbound><base /><choose><when condition="@(context.Api.Id == &quot;ai&quot;)"><choose>
  <when condition="@(!new [] { ${models.map(model => `&quot;${model}&quot;`).join(', ')} }.Contains((string)context.Request.Body.As&lt;JObject&gt;(preserveContent: true)[&quot;model&quot;]))">
    <return-response><set-status code="403" reason="Forbidden" /><set-body>{"error":{"code":"model_not_allowed"}}</set-body></return-response></when></choose></when></choose></inbound>
  <backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>`;

async function gateway(t) {
  const primary = await backend(t, 'primary'), spill = await backend(t, 'spill'), other = await backend(t, 'other');
  const tokens = [];
  const router = createApiManagementRouter({ policyRuntime: createPolicyRuntime(), managedIdentityToken: async request => { tokens.push(request); return 'mi-token'; } });
  router.registerService({ serviceName: service });
  router.registerApi({ serviceName: service, apiId: 'ai', properties: { path: 'ai', serviceUrl: 'http://127.0.0.1:9/unused', subscriptionRequired: true } });
  router.registerOperation({ serviceName: service, apiId: 'ai', operationId: 'chat', properties: { method: 'POST', urlTemplate: '/v1/chat/completions' } });
  const child = (path, properties) => router.registerChild({ serviceName: service, typePath: `service/${service}/${path}`, resourceId: `/x/service/${service}/${path}`, properties });
  child('backends/primary', { url: `${primary.url}/openai/deployments/chat`, protocol: 'http', circuitBreaker: { rules: [{ name: 'b', failureCondition: { count: 1, interval: 'PT10S', statusCodeRanges: [{ min: 500, max: 599 }] }, tripDuration: 'PT1M' }] } });
  child('backends/spill', { url: `${spill.url}/openai/deployments/chat-spill`, protocol: 'http' });
  child('backends/other', { url: `${other.url}/openai/deployments/other`, protocol: 'http' });
  child('backends/pool', { type: 'Pool', pool: { services: [{ id: '/x/backends/primary', priority: 1, weight: 1 }, { id: '/x/backends/spill', priority: 2, weight: 1 }] } });
  for (const team of ['alpha', 'beta']) {
    child(`products/team-${team}`, { displayName: `Team ${team}` });
    child(`products/team-${team}/apis/ai`, {});
    child(`subscriptions/team-${team}`, { scope: `/products/team-${team}`, state: 'active', primaryKey: `${team}-key-0000000000000000`, secondaryKey: `${team}-key2-000000000000000` });
  }
  router.registerPolicy({ serviceName: service, apiId: 'ai', xml: apiPolicy });
  router.registerPolicy({ serviceName: service, productId: 'team-beta', xml: productPolicy(['fast']) });
  const port = await listen(createApiManagementRouterServer(router), t);
  const key = team => router.services.get(service).subscriptions.get(`team-${team}`).primaryKey;
  return { router, port, primary, spill, other, tokens, ask: (team, model) => call(port, '/ai/v1/chat/completions', { model, messages: [{ role: 'user', content: 'hi' }] }, { 'ocp-apim-subscription-key': key(team) }) };
}

test('choose, set-variable and return-response route by body model; product policy applies per subscription', async t => {
  const gw = await gateway(t);
  const routed = await gw.ask('alpha', 'other');
  assert.equal(routed.status, 200);
  assert.equal(routed.json.id, 'other-1');
  assert.equal(routed.headers['x-gw-backend'], 'other');
  assert.match(routed.headers['x-correlation-id'], /^[0-9a-f-]{36}$/);
  assert.equal(gw.other.state.hits[0].path, '/openai/deployments/other/chat/completions?api-version=2024-10-21');
  assert.equal(gw.other.state.hits[0].headers.authorization, 'Bearer mi-token');
  assert.equal(gw.tokens[0].resource, 'https://cognitiveservices.azure.com');
  assert.equal(gw.tokens[0].serviceName, service);
  const unknown = await gw.ask('alpha', 'missing');
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: { code: 'model_not_found' } });
  const denied = await gw.ask('beta', 'other');
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.json, { error: { code: 'model_not_allowed' } });
  assert.equal((await gw.ask('beta', 'fast')).status, 200);
  gw.router.unregisterPolicy({ serviceName: service, productId: 'team-beta' });
  assert.equal((await gw.ask('beta', 'other')).status, 200);
});

test('retry re-selects the pool so a tripped primary fails over to the spillover member', async t => {
  const gw = await gateway(t);
  assert.equal((await gw.ask('alpha', 'fast')).json.id, 'primary-1');
  gw.primary.state.status = 503;
  const failedOver = await gw.ask('alpha', 'fast');
  assert.equal(failedOver.status, 200);
  assert.equal(failedOver.json.id, 'spill-1');
  assert.equal((await gw.ask('alpha', 'fast')).json.id, 'spill-2');
  assert.equal(gw.primary.state.hits.length, 2);
  gw.router.restart();
  gw.primary.state.status = 200;
  assert.equal((await gw.ask('alpha', 'fast')).json.id, 'primary-3');
});

test('semantic cache embeddings calls carry the gateway system-assigned identity token', async t => {
  const gw = await gateway(t);
  const state = gw.router.services.get(service);
  const api = [...state.apis.values()][0];
  const result = await gw.router.gatewayFor(state, api, `${service}.azure-api.net`).callBackend('other', { path: '/embeddings', query: { 'api-version': '2024-10-21' }, body: { input: 'x' }, systemAssigned: true });
  assert.equal(result.status, 200);
  assert.equal(gw.other.state.hits.at(-1).headers.authorization, 'Bearer mi-token');
  assert.deepEqual(gw.tokens.at(-1), { resource: 'https://cognitiveservices.azure.com', serviceName: service });
});

test('semantic cache lookup retries embeddings at a reduced width when the model refuses the native one', async () => {
  const calls = [];
  const runtime = createPolicyRuntime();
  const { inbound } = compilePolicy('<policies><inbound><llm-semantic-cache-lookup score-threshold="0.1" embeddings-backend-id="embed" embeddings-backend-auth="system-assigned" /></inbound></policies>');
  const store = new Map();
  const cache = { lookup: () => null, store: (...args) => store.set('x', args) };
  const request = { json: { messages: [{ role: 'user', content: 'hello there' }] }, headers: {}, variables: {}, gateway: {
    semanticCache: () => cache,
    callBackend: async (id, options) => { calls.push(options); return options.body.dimensions ? { status: 200, json: { data: [{ embedding: [1, 0] }] } } : { status: 400, json: {} }; } } };
  const outcome = await runtime(inbound, request);
  assert.equal(outcome.response, undefined);
  assert.deepEqual(calls.map(call => call.body.dimensions), [undefined, 768]);
  assert.ok(calls.every(call => call.systemAssigned));
  assert.deepEqual(request.semanticCache.vector, [1, 0]);
});

test('conditions, set-body and section rules compile or fail at save time', () => {
  const status = compileCondition('@(context.Response.StatusCode == 429 || context.Response.StatusCode >= 500)');
  assert.equal(status.response, true);
  assert.deepEqual([200, 429, 503].map(code => status.test({ responseStatus: code })), [false, true, true]);
  assert.equal(compileCondition('@(context.Api.Id == "ai")').test({ apiId: 'ai' }), true);
  assert.equal(compileCondition('@(!new [] { "a", "b" }.Contains((string)context.Variables["m"]))').test({ variables: { m: 'c' } }), true);
  assert.throws(() => compileCondition('@(DateTime.Now.Hour > 3)'), PolicyError);
  const body = compilePolicy('<policies><inbound><set-body>@{ var body = context.Request.Body.As&lt;JObject&gt;(preserveContent: true); body[&quot;model&quot;] = &quot;chat&quot;; return body.ToString(); }</set-body></inbound></policies>');
  assert.deepEqual(body.inbound[0], { kind: 'set-body', fields: { model: 'chat' } });
  assert.throws(() => compilePolicy('<policies><inbound><set-body>plain text</set-body></inbound></policies>'), PolicyError);
  assert.throws(() => compilePolicy('<policies><on-error><set-header name="x" exists-action="override"><value>y</value></set-header></on-error></policies>'), PolicyError);
  assert.throws(() => compilePolicy('<policies><outbound><choose><when condition="@(context.Response.StatusCode == 200)"><set-header name="x"><value>y</value></set-header></when></choose></outbound></policies>'), PolicyError);
  const store = compilePolicy('<policies><outbound><choose><when condition="@(context.Response.StatusCode == 200)"><llm-semantic-cache-store duration="60" /></when></choose></outbound></policies>');
  assert.equal(store.outbound[0].kind, 'llm-semantic-cache-store');
  assert.equal(store.outbound[0].when({ responseStatus: 500 }), false);
});

test('cache availability follows the Managed Redis resource and restartCache drops entries', () => {
  const router = createApiManagementRouter();
  router.registerService({ serviceName: service });
  router.registerChild({ serviceName: service, typePath: `service/${service}/caches/default`, properties: { useFromLocation: 'default',
    resourceId: 'https://management.azure.com/subscriptions/s/resourceGroups/g/providers/Microsoft.Cache/redisEnterprise/r1' } });
  router.setCacheResourceAvailability({ resourceId: '/subscriptions/s/resourceGroups/g/providers/Microsoft.Cache/redisEnterprise/r1', available: false });
  assert.equal(router.services.get(service).caches.get('default').available, false);
  router.setCacheResourceAvailability({ resourceId: '/subscriptions/s/resourceGroups/g/providers/Microsoft.Cache/redisEnterprise/r1', available: true });
  assert.equal(router.services.get(service).caches.get('default').available, true);
  router.semanticCaches.store(`${service}/default`, 'p', [1, 0], { status: 200, raw: Buffer.from('{}') }, 60);
  assert.ok(router.semanticCaches.lookup(`${service}/default`, 'p', [1, 0], 0.1));
  router.restartCache({ serviceName: service });
  assert.equal(router.semanticCaches.lookup(`${service}/default`, 'p', [1, 0], 0.1), null);
});

test('ARM listKeys and environment().resourceManager evaluate locally', () => {
  const keys = evaluateArmExpression("listKeys('/subscriptions/s/resourceGroups/g/providers/Microsoft.Cache/redisEnterprise/r/databases/default', '2025-07-01')", {});
  assert.equal(keys.primaryKey.length, 44);
  assert.notEqual(keys.primaryKey, keys.secondaryKey);
  const member = "listKeys('/subscriptions/s/x', '1').primaryKey";
  assert.equal(evaluateArmExpression(member, {}), evaluateArmExpression(member, {}));
  assert.notEqual(evaluateArmExpression(member, {}), keys.primaryKey);
  assert.equal(evaluateArmExpression('environment().resourceManager', {}), 'https://management.azure.com/');
});
