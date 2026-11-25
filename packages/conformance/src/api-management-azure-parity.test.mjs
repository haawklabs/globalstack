import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { compilePolicy, policyValidationError } from '../../azure-data-plane/src/apim-policy.mjs';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';

// Expected bodies and headers come from an Azure API Management capture on 2026-11-18 (Developer tier, api-version 2024-05-01).
test('gateway errors match captured Azure bodies and challenge headers', async t => {
  const router = createApiManagementRouter();
  router.registerService({ serviceName: 'cap' });
  router.registerApi({ serviceName: 'cap', apiId: 'fin', properties: { path: 'fin', serviceUrl: 'http://127.0.0.1:9', subscriptionRequired: false } });
  router.registerOperation({ serviceName: 'cap', apiId: 'fin', operationId: 'get', properties: { method: 'GET', urlTemplate: '/*' } });
  router.registerApi({ serviceName: 'cap', apiId: 'keyed', properties: { path: 'keyed', serviceUrl: 'http://127.0.0.1:9', subscriptionRequired: true } });
  router.registerOperation({ serviceName: 'cap', apiId: 'keyed', operationId: 'get', properties: { method: 'GET', urlTemplate: '/*' } });
  const server = createApiManagementRouterServer(router);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const call = (method, path, headers = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { host: 'cap.azure-api.net', ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)), challenge: res.headers['www-authenticate'] ?? null }));
    });
    req.on('error', reject); req.end();
  });
  const notFound = { statusCode: 404, message: 'Resource not found' };
  assert.deepEqual((await call('GET', '/nope/anything')).body, notFound);
  assert.deepEqual((await call('DELETE', '/fin/anything')).body, notFound);
  const challenge = 'AzureApiManagementKey realm="https://cap.azure-api.net/keyed",name="Ocp-Apim-Subscription-Key",type="header"';
  assert.deepEqual(await call('GET', '/keyed/anything'), { status: 401, challenge, body: { statusCode: 401,
    message: 'Access denied due to missing subscription key. Make sure to include subscription key when making requests to an API.' } });
  assert.deepEqual(await call('GET', '/keyed/anything', { 'ocp-apim-subscription-key': 'not-a-key' }), { status: 401, challenge, body: { statusCode: 401,
    message: 'Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription.' } });
});

test('an unknown policy element reports Azure\'s validation error with line and column', () => {
  const xml = '<policies><inbound><no-such-policy /></inbound></policies>';
  let error; try { compilePolicy(xml); } catch (caught) { error = caught; }
  assert.deepEqual(policyValidationError(xml, error), { code: 'ValidationError', message: 'One or more fields contain incorrect values:',
    details: [{ code: 'ValidationError', target: 'no-such-policy', message: "Error in element 'no-such-policy' on line 1, column 21: There is no policy matching element name" }] });
});

test('an unknown API Management SKU is rejected as Azure does', async t => {
  const { ResourceStore } = await import('../../core/src/resource-store.mjs');
  const { createArmServer } = await import('../../azure-control-plane/src/server.mjs');
  const arm = createArmServer({ store: new ResourceStore() });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const call = async (path, body) => { const response = await fetch(`http://127.0.0.1:${arm.address().port}${path}`, { method: 'PUT',
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const rg = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/g';
  await call(`${rg}?api-version=2021-04-01`, { location: 'swedencentral' });
  const rejected = await call(`${rg}/providers/Microsoft.ApiManagement/service/apim1?api-version=2024-05-01`, { location: 'swedencentral', sku: { name: 'NotASku', capacity: 1 },
    properties: { publisherEmail: 'a@b.c', publisherName: 'x' } });
  assert.deepEqual([rejected.status, rejected.body.error.code, rejected.body.error.message], [400, 'InvalidParameters', 'Invalid parameter: Invalid sku type `0`.']);
});
