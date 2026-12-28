import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createManagedIdentityService } from '../../azure-data-plane/src/managed-identity-service.mjs';

const sub = '00000000-0000-0000-0000-000000000000', tenant = sub;
const group = `/subscriptions/${sub}/resourceGroups/obo-tests`;
const siteId = `${group}/providers/Microsoft.Web/sites/approval`;
const approvalApp = '44444444-4444-4444-8444-444444444444', ordersApi = '33333333-3333-4333-8333-333333333333';
const entraIssuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
const userOid = '55555555-5555-4555-8555-555555555555';

async function fixture(t, { trusted = true } = {}) {
  const store = new ResourceStore();
  const listen = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const arm = await listen(createArmServer({ store }));
  const put = async (id, body, version = '2023-12-01') => {
    const response = await fetch(`${arm}${id}?api-version=${version}`, { method: 'PUT', headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.status < 300, text);
    return JSON.parse(text);
  };
  await put(group, { location: 'westus2' });
  const planId = `${group}/providers/Microsoft.Web/serverfarms/plan`;
  await put(planId, { location: 'westus2', sku: { name: 'Y1', tier: 'Dynamic' }, properties: {} });
  const site = await put(siteId, { location: 'westus2', kind: 'functionapp', identity: { type: 'SystemAssigned' }, properties: { serverFarmId: planId } });
  let clientId = approvalApp;
  if (!trusted) {
    const id = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/approval`;
    clientId = (await put(id, { location: 'westus2' }, '2023-01-31')).properties.clientId;
    await put(id + '/federatedIdentityCredentials/site', { properties: { issuer: 'https://identity.globalstack.test/',
      subject: site.identity.principalId, audiences: ['api://AzureADTokenExchange'] } }, '2023-01-31');
  }
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const userKeys = { keys: [{ ...await exportJWK(publicKey), kid: 'user', alg: 'RS256', use: 'sig' }] };
  const service = await createManagedIdentityService({ store, tenantId: tenant, subscriptionIds: [sub], audiences: ['api://AzureADTokenExchange'],
    applicationAudiences: [ordersApi], applicationIssuer: entraIssuer, delegatedTrusts: [{ issuer: entraIssuer, jwks: userKeys, audiences: [approvalApp] }],
    federatedCredentials: trusted ? [{ clientId: approvalApp, principalId: site.identity.principalId }] : [] });
  t.after(() => service.dispose());
  const binding = service.bind(siteId);
  const msi = await listen(createServer((req, res) => binding.handler(req, res)));
  const entra = await listen(createServer(service.tokenEndpointHandler()));
  const assertion = async () => (await (await fetch(`${msi}/MSI/token?resource=api%3A%2F%2FAzureADTokenExchange&api-version=2019-08-01`, { headers: { 'x-identity-header': binding.identityHeader } })).json()).access_token;
  const userToken = (claims = { scp: 'Approvals.Decide' }) => new SignJWT({ tid: tenant, oid: userOid, ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'user' })
    .setIssuer(entraIssuer).setAudience(approvalApp).setIssuedAt().setExpirationTime('10m').sign(privateKey);
  const exchange = async (fields) => {
    const response = await fetch(`${entra}/${tenant}/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', requested_token_use: 'on_behalf_of', client_id: clientId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: await assertion(), assertion: await userToken(), scope: `${ordersApi}/.default`, ...fields }) });
    return { status: response.status, body: await response.json() };
  };
  return { service, exchange, userToken };
}

test('on-behalf-of exchange issues a delegated token for the signed-in user through the federated client', async t => {
  const f = await fixture(t);
  const issued = await f.exchange({});
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const { payload } = await jwtVerify(issued.body.access_token, createLocalJWKSet(f.service.trust.jwks), { issuer: entraIssuer, audience: ordersApi, algorithms: ['RS256'] });
  assert.deepEqual([payload.oid, payload.scp, payload.azp, payload.idtyp], [userOid, 'Approvals.Decide', approvalApp, 'user']);
});

test('on-behalf-of rejects app-only assertions, untrusted clients, unknown scopes and other grants', async t => {
  const f = await fixture(t);
  assert.equal((await f.exchange({ assertion: await f.userToken({}) })).body.error, 'invalid_grant');
  assert.equal((await f.exchange({ scope: '99999999-9999-4999-8999-999999999999/.default' })).body.error, 'invalid_scope');
  assert.equal((await f.exchange({ requested_token_use: 'other' })).body.error, 'unsupported_grant_type');
  assert.equal((await f.exchange({ client_assertion: 'not.a.token' })).body.error, 'invalid_client');
  const untrusted = await fixture(t, { trusted: false });
  const denied = await untrusted.exchange({});
  assert.deepEqual([denied.status, denied.body.error], [401, 'invalid_client']);
});
