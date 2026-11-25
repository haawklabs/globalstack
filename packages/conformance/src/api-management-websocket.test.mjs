import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import WebSocket, { WebSocketServer } from 'ws';
import { createPolicyRuntime } from '../../azure-data-plane/src/apim-policy.mjs';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';

const policy = `<policies><inbound><base />
  <validate-jwt header-name="Authorization" failed-validation-httpcode="401" failed-validation-error-message="Unauthorized. Access token is missing or invalid." require-scheme="Bearer">
    <openid-config url="https://login.example/.well-known/openid-configuration" /><audiences><audience>api-app</audience></audiences>
  </validate-jwt></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>`;

test('websocket APIs validate the handshake and tunnel frames to the backend', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] });
  const backend = createServer(); const sockets = new WebSocketServer({ server: backend });
  const seen = [];
  sockets.on('connection', (ws, req) => { seen.push({ path: req.url, auth: Boolean(req.headers.authorization) }); ws.on('message', data => ws.send(`echo:${data}`)); });
  await new Promise(done => backend.listen(0, '127.0.0.1', done));
  const router = createApiManagementRouter({ policyRuntime: createPolicyRuntime({ resolveKeys: async () => ({ keys }) }) });
  router.registerService({ serviceName: 'gw' });
  router.registerApi({ serviceName: 'gw', apiId: 'stream', properties: { path: 'fin-stream', type: 'websocket', protocols: ['wss'],
    serviceUrl: `ws://127.0.0.1:${backend.address().port}/api/stream` } });
  router.registerPolicy({ serviceName: 'gw', apiId: 'stream', xml: policy });
  const gateway = createApiManagementRouterServer(router);
  await new Promise(done => gateway.listen(0, '127.0.0.1', done));
  t.after(async () => { for (const server of [gateway, backend]) { server.closeAllConnections(); await new Promise(done => server.close(done)); } sockets.close(); });

  const connect = headers => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/fin-stream`, { headers: { host: 'gw.azure-api.net', ...headers } });
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (_, response) => { const body = []; response.on('data', chunk => body.push(chunk));
      response.on('end', () => reject(Object.assign(new Error('rejected'), { status: response.statusCode, body: JSON.parse(Buffer.concat(body)) }))); });
    ws.on('error', error => { if (!error.status) reject(error); });
  });
  await assert.rejects(connect({}), error => error.status === 401 && error.body.message === 'Unauthorized. Access token is missing or invalid.');
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setAudience('api-app').setExpirationTime('5m').sign(privateKey);
  const ws = await connect({ authorization: `Bearer ${token}` });
  const reply = await new Promise(done => { ws.once('message', data => done(String(data))); ws.send('ping'); });
  assert.equal(reply, 'echo:ping');
  assert.deepEqual(seen, [{ path: '/api/stream', auth: true }]);
  ws.close();
  const plain = await fetch(`http://127.0.0.1:${gateway.address().port}/fin-stream`, { headers: { 'x-forwarded-host': 'gw.azure-api.net' } });
  assert.equal(plain.status, 404);
});
