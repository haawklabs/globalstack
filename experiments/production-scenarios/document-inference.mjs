import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createApiManagementRouterServer } from '../../packages/azure-data-plane/src/api-management-router.mjs';
import { createCognitiveServicesRouterServer } from '../../packages/azure-data-plane/src/cognitive-services-router.mjs';
import { httpExchange } from './http-exchange.mjs';

export async function verifyDocumentInference({ snippet, request, gatewayKey, aiKey }) {
  assert.ok(typeof snippet === 'string' && snippet.trim() && snippet.length <= 600, 'Expected indexed document text');
  const body = { messages: [{ role: 'system', content: snippet }, { role: 'user', content: 'Return the indexed text.' }], max_tokens: 200 };
  const send = headers => request({ headers, body });
  const missingGateway = await send({ 'api-key': aiKey });
  assert.equal(missingGateway.status, 401, 'Gateway must require a subscription key');
  assert.ok(missingGateway.headers?.['www-authenticate']?.startsWith('AzureApiManagementKey'), 'Gateway must issue its own challenge');
  const subscription = { 'ocp-apim-subscription-key': gatewayKey };
  const missingAi = await send(subscription);
  assert.ok(missingAi.status === 401 && missingAi.body?.error?.code === '401', 'AI endpoint must require a key');
  const answer = await send({ ...subscription, 'api-key': aiKey });
  assert.equal(answer.status, 200, 'Document inference failed');
  assert.ok(answer.body?.choices?.[0]?.message?.content === snippet.trim(), 'Inference did not return the indexed text');
  return { succeeded: true };
}

export async function probeDocumentInference({ environment, group, runId, location, snippet }) {
  const { runtime, request } = environment;
  const serviceName = `gs${runId}-inference`, apiId = 'inference';
  const account = `${group}/providers/Microsoft.CognitiveServices/accounts/${serviceName}`;
  const deployment = `${account}/deployments/chat`;
  const arm = (method, path, body) => request(method, `${path}?api-version=2024-10-01`, body);
  const gateway = runtime.apiManagementRouter;
  const servers = [];
  async function listen(server) {
    servers.push(server);
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    return `http://127.0.0.1:${server.address().port}`;
  }
  try {
    assert.ok([200, 201].includes((await arm('PUT', account, { location, kind: 'OpenAI', sku: { name: 'S0' },
      properties: { customSubDomainName: serviceName, publicNetworkAccess: 'Enabled' } })).status));
    assert.ok([200, 201].includes((await arm('PUT', deployment, { sku: { name: 'GlobalStandard', capacity: 10 },
      properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } } })).status));
    const keys = await arm('POST', `${account}/listKeys`);
    assert.equal(keys.status, 200);
    assert.ok(typeof keys.body?.key1 === 'string' && keys.body.key1.length > 0, 'AI endpoint did not issue a key');
    const gatewayKey = randomBytes(16).toString('hex');
    const origin = await listen(createCognitiveServicesRouterServer(runtime.cognitiveServicesRouter));
    gateway.registerService({ serviceName });
    gateway.registerApi({ serviceName, apiId, properties: { path: apiId, serviceUrl: `${origin}/openai/deployments/chat` } });
    gateway.registerOperation({ serviceName, apiId, operationId: 'chat', properties: { method: 'POST', urlTemplate: '/chat/completions' } });
    gateway.registerChild({ serviceName, typePath: `service/${serviceName}/subscriptions/probe`,
      properties: { state: 'active', scope: `/apis/${apiId}`, primaryKey: gatewayKey } });
    const endpoint = await listen(createApiManagementRouterServer(gateway));
    return await verifyDocumentInference({ snippet, gatewayKey, aiKey: keys.body.key1,
      request: options => httpExchange(`${endpoint}/${apiId}/chat/completions?api-version=2024-10-21`, {
        ...options, method: 'POST', timeoutMs: 15000, maxResponseBytes: 65536,
        headers: { ...options.headers, host: `${serviceName}.azure-api.net` },
      }) });
  } finally {
    gateway.unregisterService(serviceName);
    await Promise.all(servers.filter(server => server.listening).map(server => new Promise(done => {
      server.close(done);
      server.closeAllConnections();
    })));
    for (const path of [deployment, account]) {
      assert.ok([200, 202, 204, 404].includes((await arm('DELETE', path)).status), 'AI resource deletion failed');
      assert.equal((await arm('GET', path)).status, 404, 'AI resource remained after deletion');
    }
  }
}
