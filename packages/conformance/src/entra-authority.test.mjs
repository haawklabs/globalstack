import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { createWorkloadClaimsVerifier } from '../../azure-data-plane/src/workload-token-auth.mjs';
import { withEntraTrust } from '../../azure-data-plane/src/entra-authority.mjs';
import { adminAppId, certificateAssertion, decode, entraFixture, entraIssuer, selfSignedCertificate, subscription, tenant } from './entra-fixture.mjs';

test('OpenID configuration and JWKS describe the local authority', async t => {
  const f = await entraFixture(t);
  const config = await (await fetch(`${f.login}/${tenant}/v2.0/.well-known/openid-configuration`)).json();
  assert.equal(config.issuer, entraIssuer);
  assert.equal(config.token_endpoint, `${f.login}/${tenant}/oauth2/v2.0/token`);
  assert.equal(config.authorization_endpoint, `${f.login}/${tenant}/oauth2/v2.0/authorize`);
  assert.equal(config.device_authorization_endpoint, `${f.login}/${tenant}/oauth2/v2.0/devicecode`);
  const common = await (await fetch(`${f.login}/common/v2.0/.well-known/openid-configuration`)).json();
  assert.equal(common.issuer, 'https://login.microsoftonline.com/{tenantid}/v2.0');
  const keys = await (await fetch(config.jwks_uri)).json();
  assert.deepEqual(keys, f.authority.trust.jwks);
  assert.ok(keys.keys.every(key => key.kty === 'RSA' && !('d' in key)));
  assert.deepEqual(await (await fetch(`${f.login}/discovery/v2.0/keys`)).json(), keys);
  const unknown = await fetch(`${f.login}/99999999-9999-4999-8999-999999999999/v2.0/.well-known/openid-configuration`);
  assert.equal(unknown.status, 400);
  assert.deepEqual((await unknown.json()).error_codes, [90002]);
});

test('client credentials with a secret issue a v2 app token with Graph roles', async t => {
  const f = await entraFixture(t);
  const issued = await f.token({ grant_type: 'client_credentials', client_id: adminAppId, client_secret: 'local-admin-secret', scope: 'https://graph.microsoft.com/.default' });
  assert.equal(issued.status, 200);
  assert.deepEqual(Object.keys(issued.body).sort(), ['access_token', 'expires_in', 'ext_expires_in', 'token_type']);
  const { payload, protectedHeader } = await jwtVerify(issued.body.access_token, createLocalJWKSet(f.authority.trust.jwks), { issuer: entraIssuer, audience: 'https://graph.microsoft.com' });
  assert.equal(protectedHeader.alg, 'RS256');
  assert.equal(payload.tid, tenant);
  assert.equal(payload.ver, '2.0');
  assert.equal(payload.idtyp, 'app');
  assert.equal(payload.azp, adminAppId);
  assert.equal(payload.appid, adminAppId);
  assert.equal(payload.azpacr, '1');
  assert.equal(payload.sub, payload.oid);
  assert.equal(payload.scp, undefined);
  assert.ok(payload.roles.includes('Application.ReadWrite.All'));
  assert.ok(payload.nbf <= payload.iat && payload.exp > payload.iat);
  const basic = await f.token({ grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default' },
    { authorization: `Basic ${Buffer.from(`${adminAppId}:local-admin-secret`).toString('base64')}` });
  assert.equal(basic.status, 200);
});

test('client credentials errors use AADSTS codes in the Entra error shape', async t => {
  const f = await entraFixture(t);
  const wrong = await f.token({ grant_type: 'client_credentials', client_id: adminAppId, client_secret: 'nope', scope: 'https://graph.microsoft.com/.default' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'invalid_client');
  assert.deepEqual(wrong.body.error_codes, [7000215]);
  assert.match(wrong.body.error_description, /^AADSTS7000215: Invalid client secret provided\./);
  assert.match(wrong.body.error_description, /Trace ID: .+ Correlation ID: .+ Timestamp: /);
  assert.ok(wrong.body.trace_id && wrong.body.correlation_id && wrong.body.timestamp);
  assert.equal(wrong.body.error_uri, 'https://login.microsoftonline.com/error?code=7000215');
  assert.ok(!JSON.stringify(wrong.body).includes('nope'));

  const unknown = await f.token({ grant_type: 'client_credentials', client_id: '99999999-9999-4999-8999-999999999999', client_secret: 'x', scope: 'https://graph.microsoft.com/.default' });
  assert.deepEqual([unknown.status, unknown.body.error, unknown.body.error_codes], [400, 'unauthorized_client', [700016]]);

  const delegatedScope = await f.token({ grant_type: 'client_credentials', client_id: adminAppId, client_secret: 'local-admin-secret', scope: 'User.Read' });
  assert.deepEqual([delegatedScope.status, delegatedScope.body.error, delegatedScope.body.error_codes], [400, 'invalid_scope', [70011]]);

  const missingResource = await f.token({ grant_type: 'client_credentials', client_id: adminAppId, client_secret: 'local-admin-secret', scope: 'api://nothing-here/.default' });
  assert.deepEqual([missingResource.body.error, missingResource.body.error_codes], ['invalid_resource', [500011]]);

  const noSecret = await f.token({ grant_type: 'client_credentials', client_id: adminAppId, scope: 'https://graph.microsoft.com/.default' });
  assert.deepEqual([noSecret.status, noSecret.body.error, noSecret.body.error_codes], [401, 'invalid_client', [7000218]]);

  const grant = await f.token({ grant_type: 'implicit', client_id: adminAppId });
  assert.deepEqual([grant.body.error, grant.body.error_codes], ['unsupported_grant_type', [70003]]);
});

test('custom API tokens carry the app ID audience and the assigned application roles', async t => {
  const f = await entraFixture(t);
  const roleId = 'a3e1d4c2-5f6b-4a7c-8d9e-0f1a2b3c4d5e';
  const api = await f.confidentialApp('orders-api', { appRoles: [{ id: roleId, value: 'Orders.Write', displayName: 'Write orders', allowedMemberTypes: ['Application'], isEnabled: true }] });
  await f.admin('PATCH', `/applications/${api.app.id}`, { identifierUris: [`api://${api.app.appId}`] });
  const caller = await f.confidentialApp('orders-worker');
  const before = decode(await f.appToken(caller.app.appId, caller.secret, `api://${api.app.appId}/.default`));
  assert.equal(before.aud, api.app.appId);
  assert.equal(before.roles, undefined);
  await f.admin('POST', `/servicePrincipals/${api.sp.id}/appRoleAssignedTo`, { principalId: caller.sp.id, resourceId: api.sp.id, appRoleId: roleId });
  const after = decode(await f.appToken(caller.app.appId, caller.secret, `${api.app.appId}/.default`));
  assert.deepEqual(after.roles, ['Orders.Write']);
  assert.equal(after.oid, caller.sp.id);

  const noSp = await f.admin('POST', '/applications', { displayName: 'no-sp' });
  const { secretText } = await f.admin('POST', `/applications/${noSp.id}/addPassword`, {});
  const missing = await f.token({ grant_type: 'client_credentials', client_id: noSp.appId, client_secret: secretText, scope: 'https://graph.microsoft.com/.default' });
  assert.deepEqual([missing.body.error, missing.body.error_codes], ['invalid_client', [7000229]]);
});

test('an API that verifies tokens with the published keys authorizes by app role', async t => {
  const f = await entraFixture(t);
  const roleId = 'c1f0a7de-2b34-4c56-9d78-1e2f3a4b5c6d';
  const orders = await f.confidentialApp('orders-api', { appRoles: [{ id: roleId, value: 'Orders.Write', displayName: 'Write orders', allowedMemberTypes: ['Application'], isEnabled: true }] });
  const { jwks_uri: jwksUri, issuer } = await (await fetch(`${f.login}/${tenant}/v2.0/.well-known/openid-configuration`)).json();
  const keys = createRemoteJWKSet(new URL(jwksUri));
  const api = createServer(async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const verified = await jwtVerify(token, keys, { issuer, audience: orders.app.appId }).catch(() => null);
    res.writeHead(!verified ? 401 : verified.payload.roles?.includes('Orders.Write') ? 201 : 403).end();
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const post = async token => (await fetch(`http://127.0.0.1:${api.address().port}/orders`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {} })).status;

  const worker = await f.confidentialApp('orders-worker'), reader = await f.confidentialApp('orders-reader');
  await f.admin('POST', `/servicePrincipals/${orders.sp.id}/appRoleAssignedTo`, { principalId: worker.sp.id, resourceId: orders.sp.id, appRoleId: roleId });
  const scope = `${orders.app.appId}/.default`;
  const allowed = await f.appToken(worker.app.appId, worker.secret, scope), refused = await f.appToken(reader.app.appId, reader.secret, scope);
  assert.equal(await post(allowed), 201);
  assert.equal(await post(refused), 403);
  assert.equal(await post(), 401);
  assert.equal(await post(await f.appToken(worker.app.appId, worker.secret)), 401, 'a token for another audience');

  const [header, , signature] = refused.split('.');
  const claims = { ...decode(refused), roles: ['Orders.Write'] };
  assert.equal(await post(`${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`), 401, 'a role added after signing');
  const { privateKey } = await generateKeyPair('RS256');
  assert.equal(await post(await new SignJWT(claims).setProtectedHeader(decodeProtectedHeader(refused)).sign(privateKey)), 401, 'a key that is not published');
});

test('certificate client assertions authenticate through application key credentials', async t => {
  const f = await entraFixture(t);
  const { app } = await f.confidentialApp('cert-client');
  const certificate = selfSignedCertificate('cert-client');
  await f.admin('PATCH', `/applications/${app.id}`, { keyCredentials: [{ type: 'AsymmetricX509Cert', usage: 'Verify', key: certificate.base64, displayName: 'CN=cert-client' }] });
  const read = await f.admin('GET', `/applications/${app.id}`);
  assert.equal(read.keyCredentials.length, 1);
  assert.equal(read.keyCredentials[0].key, null);
  assert.equal(Buffer.from(read.keyCredentials[0].customKeyIdentifier, 'base64').toString('base64url'), certificate.x5t);
  const selected = await f.admin('GET', `/applications/${app.id}?$select=keyCredentials`);
  assert.equal(selected.keyCredentials[0].key, certificate.base64);

  const audience = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
  const exchange = async (assertion, extra = {}) => f.token({ grant_type: 'client_credentials', client_id: app.appId, scope: 'https://storage.azure.com/.default',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion, ...extra });
  // A snapshot of the directory brings the certificates back.
  const saved = serialize(f.authority.directory.captureSnapshot());
  await f.admin('DELETE', `/applications/${app.id}`);
  f.authority.directory.restoreSnapshot(deserialize(saved));
  const issued = await exchange(await certificateAssertion(certificate, app.appId, audience));
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const claims = decode(issued.body.access_token);
  assert.equal(claims.aud, 'https://storage.azure.com');
  assert.equal(claims.azpacr, '2');
  assert.equal((await exchange(await certificateAssertion(certificate, app.appId, audience, { header: { 'x5t#S256': certificate.x5tS256 } }))).status, 200);
  assert.equal((await exchange(await certificateAssertion(certificate, app.appId, `${f.login}/${tenant}/oauth2/v2.0/token`))).status, 200);

  const other = selfSignedCertificate('other');
  const unknownKey = await exchange(await certificateAssertion(other, app.appId, audience));
  assert.deepEqual([unknownKey.status, unknownKey.body.error, unknownKey.body.error_codes], [401, 'invalid_client', [700027]]);
  const forged = await exchange(await certificateAssertion({ ...other, x5t: certificate.x5t }, app.appId, audience, { header: { x5t: certificate.x5t } }));
  assert.deepEqual([forged.body.error, forged.body.error_codes], ['invalid_client', [700027]]);
  const wrongAudience = await exchange(await certificateAssertion(certificate, app.appId, 'https://example.com/token'));
  assert.deepEqual([wrongAudience.body.error, wrongAudience.body.error_codes], ['invalid_client', [700021]]);
  const expired = await exchange(await certificateAssertion(certificate, app.appId, audience, { expiresIn: Math.floor(Date.now() / 1000) - 60 }));
  assert.deepEqual([expired.body.error, expired.body.error_codes], ['invalid_client', [700024]]);
  const badType = await exchange(await certificateAssertion(certificate, app.appId, audience), { client_assertion_type: 'other' });
  assert.equal(badType.body.error, 'invalid_request');

  const invalidKey = await f.call(await f.adminToken(), 'PATCH', `/applications/${app.id}`, { keyCredentials: [{ type: 'AsymmetricX509Cert', usage: 'Verify', key: 'bm90IGEgY2VydA==' }] });
  assert.deepEqual([invalidKey.status, invalidKey.body.error.code], [400, 'Request_BadRequest']);
});

test('issued tokens verify with the data-plane workload claims verifier', async t => {
  const f = await entraFixture(t);
  const worker = await f.confidentialApp('storage-worker');
  const accessToken = await f.appToken(worker.app.appId, worker.secret, 'https://storage.azure.com/.default');
  const verify = createWorkloadClaimsVerifier({ trusts: withEntraTrust([], f.authority), audiences: ['https://storage.azure.com', 'https://storage.azure.com/'] });
  const claims = await verify({ authorization: `Bearer ${accessToken}`, subscription });
  assert.equal(claims.principal, worker.sp.id);
  assert.equal(claims.tenant, tenant);
  assert.equal(claims.client, worker.app.appId);
  assert.equal(claims.delegated, false);
  assert.equal(claims.applicationType, 'app');
  assert.equal(await verify({ authorization: `Bearer ${accessToken}`, subscription: '99999999-9999-4999-8999-999999999999' }), null);
  const graphToken = await f.appToken(worker.app.appId, worker.secret);
  assert.equal(await verify({ authorization: `Bearer ${graphToken}`, subscription }), null);
  const other = await entraFixture(t);
  const foreign = createWorkloadClaimsVerifier({ trusts: [other.authority.trust], audiences: ['https://storage.azure.com'] });
  assert.equal(await foreign({ authorization: `Bearer ${accessToken}`, subscription }), null);
  const management = await f.appToken(worker.app.appId, worker.secret, 'https://management.core.windows.net//.default');
  assert.equal(decode(management).aud, 'https://management.core.windows.net/');
  assert.deepEqual(withEntraTrust(null, null), []);
});
