import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createWorkloadClaimsVerifier } from '../../azure-data-plane/src/workload-token-auth.mjs';
import { decode, entraFixture, subscription } from './entra-fixture.mjs';

const githubIssuer = 'https://token.actions.githubusercontent.com';
const subject = 'repo:contoso/inventory:ref:refs/heads/main';

async function externalIdentity() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...await exportJWK(publicKey), kid: 'gh-1', alg: 'RS256', use: 'sig' }] };
  const sign = ({ iss = githubIssuer, sub = subject, aud = 'api://AzureADTokenExchange', exp = '5m', key = privateKey } = {}) => new SignJWT({ repository: 'contoso/inventory' })
    .setProtectedHeader({ alg: 'RS256', kid: 'gh-1' }).setIssuer(iss).setSubject(sub).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key);
  return { jwks, sign };
}

test('a trusted external assertion matching a federated identity credential exchanges for an app token', async t => {
  const github = await externalIdentity();
  const f = await entraFixture(t, { authority: { externalIssuers: [{ issuer: githubIssuer, jwks: github.jwks }] } });
  const { app, sp } = await f.confidentialApp('deployer');
  const token = await f.adminToken();
  const created = await f.call(token, 'POST', `/applications/${app.id}/federatedIdentityCredentials`, { name: 'main-branch', issuer: githubIssuer, subject, audiences: ['api://AzureADTokenExchange'] });
  assert.equal(created.status, 201);
  assert.deepEqual([created.body.name, created.body.subject, created.body.audiences], ['main-branch', subject, ['api://AzureADTokenExchange']]);
  assert.equal((await f.call(token, 'GET', `/applications/${app.id}/federatedIdentityCredentials`)).body.value.length, 1);
  assert.equal((await f.call(token, 'GET', `/applications/${app.id}/federatedIdentityCredentials/${created.body.id}`)).body.issuer, githubIssuer);

  const exchange = async assertion => f.token({ grant_type: 'client_credentials', client_id: app.appId, scope: 'https://management.azure.com/.default',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion });
  const issued = await exchange(await github.sign());
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const claims = decode(issued.body.access_token);
  assert.deepEqual([claims.aud, claims.oid, claims.azp, claims.azpacr, claims.idtyp], ['https://management.azure.com', sp.id, app.appId, '2', 'app']);
  const verify = createWorkloadClaimsVerifier({ trusts: [f.authority.trust], audiences: ['https://management.azure.com'] });
  assert.equal((await verify({ authorization: `Bearer ${issued.body.access_token}`, subscription })).principal, sp.id);

  const wrongSubject = await exchange(await github.sign({ sub: 'repo:contoso/inventory:pull_request' }));
  assert.deepEqual([wrongSubject.status, wrongSubject.body.error, wrongSubject.body.error_codes], [401, 'invalid_client', [700213]]);
  const wrongAudience = await exchange(await github.sign({ aud: 'api://Other' }));
  assert.deepEqual(wrongAudience.body.error_codes, [70021]);
  assert.match(wrongAudience.body.error_description, /AADSTS70021: No matching federated identity record found for presented assertion\./);
  const unknownIssuer = await exchange(await github.sign({ iss: 'https://issuer.example.com' }));
  assert.deepEqual(unknownIssuer.body.error_codes, [700211]);
  const forger = await generateKeyPair('RS256');
  const forged = await exchange(await github.sign({ key: forger.privateKey }));
  assert.deepEqual([forged.body.error, forged.body.error_codes], ['invalid_client', [50013]]);
  const expired = await exchange(await github.sign({ exp: Math.floor(Date.now() / 1000) - 10 }));
  assert.deepEqual(expired.body.error_codes, [700024]);

  assert.equal((await f.call(token, 'PATCH', `/applications/${app.id}/federatedIdentityCredentials/${created.body.id}`, { subject: 'repo:contoso/inventory:pull_request' })).status, 204);
  assert.equal((await exchange(await github.sign({ sub: 'repo:contoso/inventory:pull_request' }))).status, 200);
  assert.equal((await f.call(token, 'DELETE', `/applications/${app.id}/federatedIdentityCredentials/${created.body.id}`)).status, 204);
  assert.deepEqual((await exchange(await github.sign())).body.error_codes, [700211]);
});

test('federated credentials need a configured issuer trust and valid definitions', async t => {
  const github = await externalIdentity();
  const f = await entraFixture(t);
  const { app } = await f.confidentialApp('untrusted');
  const token = await f.adminToken();
  await f.admin('POST', `/applications/${app.id}/federatedIdentityCredentials`, { name: 'main', issuer: githubIssuer, subject, audiences: ['api://AzureADTokenExchange'] });
  const untrusted = await f.token({ grant_type: 'client_credentials', client_id: app.appId, scope: 'https://graph.microsoft.com/.default',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: await github.sign() });
  assert.deepEqual([untrusted.status, untrusted.body.error, untrusted.body.error_codes], [401, 'invalid_client', [50166]]);

  const post = body => f.call(token, 'POST', `/applications/${app.id}/federatedIdentityCredentials`, body);
  assert.equal((await post({ name: 'main', issuer: githubIssuer, subject: 'other', audiences: ['api://AzureADTokenExchange'] })).status, 409);
  assert.equal((await post({ name: 'two-audiences', issuer: githubIssuer, subject: 'x', audiences: ['a', 'b'] })).status, 400);
  assert.equal((await post({ name: 'http', issuer: 'http://insecure.example.com', subject: 'x', audiences: ['api://AzureADTokenExchange'] })).status, 400);
  assert.equal((await post({ name: 'bad name!', issuer: githubIssuer, subject: 'x', audiences: ['api://AzureADTokenExchange'] })).status, 400);
  const defaulted = await post({ name: 'defaulted', issuer: githubIssuer, subject: 'repo:contoso/inventory:environment:prod' });
  assert.deepEqual(defaulted.body.audiences, ['api://AzureADTokenExchange']);
  const reader = await f.confidentialApp('reader');
  assert.equal((await f.call(await f.appToken(reader.app.appId, reader.secret), 'GET', `/applications/${app.id}/federatedIdentityCredentials`)).status, 403);
});
