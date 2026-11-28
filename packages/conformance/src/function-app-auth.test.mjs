import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createFunctionsRouter } from '../../azure-data-plane/src/functions-router.mjs';
import { createFunctionAppAuthorizer } from '../../azure-data-plane/src/function-app-auth.mjs';

const sub = '00000000-0000-0000-0000-000000000000';
const siteId = `/subscriptions/${sub}/resourceGroups/agents/providers/Microsoft.Web/sites/support-mcp`;
const mcpAudience = '33333333-3333-4333-8333-333333333333';
const agentClient = '11111111-1111-4111-8111-111111111111';
const agent = '22222222-2222-4222-8222-222222222222';
const issuer = `https://login.microsoftonline.com/${sub}/v2.0`;

test('Functions MCP endpoints on native workers apply authsettingsV2 Entra validation before the host', async t => {
  const pair = await generateKeyPair('RS256');
  const key = { ...await exportJWK(pair.publicKey), alg: 'RS256', use: 'sig', kid: 'entra' };
  const seen = [];
  const worker = createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('event: message\ndata: {}\n\n'); });
  await new Promise(done => worker.listen(0, '127.0.0.1', done));
  const store = new ResourceStore();
  const router = createFunctionsRouter({ nativeWorkers: [{ appResourceId: siteId, origin: `http://127.0.0.1:${worker.address().port}` }],
    authorizeNative: createFunctionAppAuthorizer({ store, trusts: [{ issuer, tenantId: sub, subscriptionIds: [sub], jwks: { keys: [key] } }] }) });
  router.registerApp({ appName: 'support-mcp', resourceId: siteId });
  const front = createServer(router.handler());
  await new Promise(done => front.listen(0, '127.0.0.1', done));
  t.after(async () => { for (const server of [front, worker]) { server.closeAllConnections(); await new Promise(done => server.close(done)); } });
  const send = (path, headers = {}) => new Promise((done, fail) => {
    const req = request({ port: front.address().port, host: '127.0.0.1', path, method: 'POST',
      headers: { host: 'support-mcp.azurewebsites.net', 'content-type': 'application/json', ...headers } }, res => {
      res.resume(); res.on('end', () => done({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', fail); req.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  });
  const token = async ({ aud = mcpAudience, azp = agentClient } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return `Bearer ${await new SignJWT({ iss: issuer, aud, tid: sub, oid: agent, azp, idtyp: 'app', iat: now, nbf: now, exp: now + 600 })
      .setProtectedHeader({ alg: 'RS256', kid: 'entra' }).sign(pair.privateKey)}`;
  };

  // Without authsettingsV2 the request reaches the host, which applies its own key checks.
  assert.equal((await send('/runtime/webhooks/mcp', { 'x-ms-client-principal-id': 'spoofed' })).status, 200);
  assert.equal(seen.at(-1).headers['x-ms-client-principal-id'], undefined);

  store.resources.set(`${siteId.toLowerCase()}/config/authsettingsv2`, { type: 'Microsoft.Web/sites/config', properties: {
    platform: { enabled: true },
    globalValidation: { requireAuthentication: true, unauthenticatedClientAction: 'Return401' },
    identityProviders: { azureActiveDirectory: { enabled: true,
      registration: { clientId: mcpAudience, openIdIssuer: issuer },
      validation: { allowedAudiences: [mcpAudience, `api://${mcpAudience}`],
        defaultAuthorizationPolicy: { allowedApplications: [agentClient] } } } } } });
  const calls = seen.length;
  const anonymous = await send('/runtime/webhooks/mcp');
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers['www-authenticate'], /^Bearer realm="support-mcp\.azurewebsites\.net"/);
  assert.equal((await send('/runtime/webhooks/mcp/sse')).status, 401);
  assert.equal((await send('/runtime/webhooks/mcp', { authorization: await token({ aud: 'https://management.azure.com' }) })).status, 401);
  assert.equal((await send('/runtime/webhooks/mcp', { authorization: await token({ azp: '55555555-5555-4555-8555-555555555555' }) })).status, 403);
  assert.equal(seen.length, calls, 'Rejected calls never reach the Functions host');
  const accepted = await send('/runtime/webhooks/mcp', { authorization: await token(), 'x-ms-client-principal-id': 'spoofed' });
  assert.equal(accepted.status, 200);
  assert.equal(seen.at(-1).url, '/runtime/webhooks/mcp');
  assert.equal(seen.at(-1).headers['x-ms-client-principal-id'], agent);
  assert.equal(JSON.parse(Buffer.from(seen.at(-1).headers['x-ms-client-principal'], 'base64')).auth_typ, 'aad');

  // App Service always accepts the registration's client ID; the Application ID URI must be listed explicitly.
  const aad = store.resources.get(`${siteId.toLowerCase()}/config/authsettingsv2`).properties.identityProviders.azureActiveDirectory;
  aad.validation.allowedAudiences = ['https://support-mcp.example.test'];
  assert.equal((await send('/runtime/webhooks/mcp', { authorization: await token() })).status, 200);
  assert.equal((await send('/runtime/webhooks/mcp', { authorization: await token({ aud: `api://${mcpAudience}` }) })).status, 401);
  assert.equal((await send('/runtime/webhooks/mcp', { authorization: await token({ aud: 'https://support-mcp.example.test' }) })).status, 200);

  store.resources.get(`${siteId.toLowerCase()}/config/authsettingsv2`).properties.globalValidation.unauthenticatedClientAction = 'RedirectToLoginPage';
  assert.equal((await send('/runtime/webhooks/mcp', { authorization: await token() })).status, 501);
});
