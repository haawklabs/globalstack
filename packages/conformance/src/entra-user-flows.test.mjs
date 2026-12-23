import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkloadClaimsVerifier } from '../../azure-data-plane/src/workload-token-auth.mjs';
import { decode, domain, entraFixture, pkce, subscription, tenant } from './entra-fixture.mjs';

const redirect = 'http://localhost:3000/callback';

async function authorize(f, params) {
  const response = await fetch(`${f.login}/${tenant}/oauth2/v2.0/authorize?${new URLSearchParams(params)}`, { redirect: 'manual' });
  return { status: response.status, location: response.headers.get('location') ? new URL(response.headers.get('location')) : null, text: response.status === 302 ? '' : await response.text() };
}

async function publicApp(f, extra = {}) {
  const app = await f.admin('POST', '/applications', { displayName: 'spa-client', publicClient: { redirectUris: [redirect] }, isFallbackPublicClient: true, ...extra });
  await f.admin('POST', '/servicePrincipals', { appId: app.appId });
  return app;
}

test('authorization code with PKCE signs in the local user and issues access, ID and refresh tokens', async t => {
  const f = await entraFixture(t);
  const app = await publicApp(f);
  const { verifier, challenge } = pkce();
  const auth = await authorize(f, { client_id: app.appId, response_type: 'code', redirect_uri: redirect, scope: 'openid profile offline_access User.Read',
    state: 'xyz', nonce: 'n-1', code_challenge: challenge, code_challenge_method: 'S256' });
  assert.equal(auth.status, 302);
  assert.equal(auth.location.origin + auth.location.pathname, redirect);
  assert.equal(auth.location.searchParams.get('state'), 'xyz');
  const code = auth.location.searchParams.get('code');
  const issued = await f.token({ grant_type: 'authorization_code', client_id: app.appId, code, redirect_uri: redirect, code_verifier: verifier });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const access = decode(issued.body.access_token), id = decode(issued.body.id_token);
  assert.equal(access.aud, 'https://graph.microsoft.com');
  assert.equal(access.idtyp, 'user');
  assert.equal(access.azp, app.appId);
  assert.equal(access.azpacr, '0');
  assert.equal(access.preferred_username, `localdev@${domain}`);
  assert.equal(access.oid, f.authority.localUserId);
  assert.notEqual(access.sub, access.oid);
  assert.deepEqual(access.scp.split(' ').sort(), ['User.Read', 'openid', 'profile']);
  assert.equal(access.roles, undefined);
  assert.equal(id.aud, app.appId);
  assert.equal(id.nonce, 'n-1');
  assert.equal(id.name, 'Local Developer');
  assert.equal(id.sub, access.sub);
  assert.ok(issued.body.refresh_token);
  assert.match(issued.body.scope, /User\.Read/);

  const me = await f.call(issued.body.access_token, 'GET', '/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.userPrincipalName, `localdev@${domain}`);

  for (const key of [access.oid, me.body.userPrincipalName]) {
    assert.equal((await f.call(issued.body.access_token, 'GET', `/users/${key}/memberOf`)).status, 200);
  }
  const other = await f.call(issued.body.access_token, 'GET', `/users/other@${domain}/memberOf`);
  assert.equal(other.status, 403);

  const reused = await f.token({ grant_type: 'authorization_code', client_id: app.appId, code, redirect_uri: redirect, code_verifier: verifier });
  assert.deepEqual([reused.body.error, reused.body.error_codes], ['invalid_grant', [54005]]);

  const refreshed = await f.token({ grant_type: 'refresh_token', client_id: app.appId, refresh_token: issued.body.refresh_token, scope: 'User.Read' });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.ok(refreshed.body.refresh_token && refreshed.body.refresh_token !== issued.body.refresh_token);
  assert.equal(decode(refreshed.body.access_token).oid, f.authority.localUserId);
  const badRefresh = await f.token({ grant_type: 'refresh_token', client_id: app.appId, refresh_token: 'garbage' });
  assert.equal(badRefresh.body.error, 'invalid_grant');
});

test('PKCE is required for public clients and the verifier must match', async t => {
  const f = await entraFixture(t);
  const app = await publicApp(f);
  const missing = await authorize(f, { client_id: app.appId, response_type: 'code', redirect_uri: redirect, scope: 'User.Read', state: 's' });
  assert.equal(missing.location.searchParams.get('error'), 'invalid_request');
  assert.equal(missing.location.searchParams.get('state'), 's');
  const plain = await authorize(f, { client_id: app.appId, response_type: 'code', redirect_uri: redirect, scope: 'User.Read', code_challenge: pkce().verifier, code_challenge_method: 'plain' });
  assert.equal(plain.location.searchParams.get('error'), 'invalid_request');

  const { challenge } = pkce();
  const auth = await authorize(f, { client_id: app.appId, response_type: 'code', redirect_uri: redirect, scope: 'User.Read', code_challenge: challenge, code_challenge_method: 'S256' });
  const mismatch = await f.token({ grant_type: 'authorization_code', client_id: app.appId, code: auth.location.searchParams.get('code'), redirect_uri: redirect, code_verifier: pkce().verifier });
  assert.deepEqual([mismatch.status, mismatch.body.error, mismatch.body.error_codes], [400, 'invalid_grant', [501481]]);

  const badCode = await f.token({ grant_type: 'authorization_code', client_id: app.appId, code: 'nope', redirect_uri: redirect, code_verifier: 'x' });
  assert.deepEqual([badCode.body.error, badCode.body.error_codes], ['invalid_grant', [70000]]);

  const scope = await authorize(f, { client_id: app.appId, response_type: 'code', redirect_uri: redirect, scope: 'User.Fly', code_challenge: challenge, code_challenge_method: 'S256' });
  assert.equal(scope.location.searchParams.get('error'), 'invalid_scope');
  assert.match(scope.location.searchParams.get('error_description'), /^AADSTS70011:/);

  const wrongRedirect = await authorize(f, { client_id: app.appId, response_type: 'code', redirect_uri: 'http://localhost:9/evil', scope: 'User.Read', code_challenge: challenge, code_challenge_method: 'S256' });
  assert.equal(wrongRedirect.status, 400);
  assert.equal(wrongRedirect.location, null);
  assert.match(wrongRedirect.text, /AADSTS50011/);
  const unknownClient = await authorize(f, { client_id: '99999999-9999-4999-8999-999999999999', response_type: 'code', scope: 'User.Read' });
  assert.match(unknownClient.text, /AADSTS700016/);
});

test('confidential web clients redeem codes with their secret, and the redirect URI must match', async t => {
  const f = await entraFixture(t);
  const web = await f.confidentialApp('web-app', { web: { redirectUris: ['https://localhost:5001/signin-oidc'] } });
  const auth = await authorize(f, { client_id: web.app.appId, response_type: 'code', redirect_uri: 'https://localhost:5001/signin-oidc', scope: 'openid User.Read', response_mode: 'form_post' });
  assert.equal(auth.status, 200);
  const code = /name="code" value="([^"]+)"/.exec(auth.text)[1];
  const noSecret = await f.token({ grant_type: 'authorization_code', client_id: web.app.appId, code, redirect_uri: 'https://localhost:5001/signin-oidc' });
  assert.deepEqual([noSecret.status, noSecret.body.error_codes], [401, [7000218]]);
  const wrongRedirect = await f.token({ grant_type: 'authorization_code', client_id: web.app.appId, client_secret: web.secret, code, redirect_uri: 'https://localhost:5001/other' });
  assert.equal(wrongRedirect.body.error, 'invalid_grant');
  const fresh = await authorize(f, { client_id: web.app.appId, response_type: 'code', redirect_uri: 'https://localhost:5001/signin-oidc', scope: 'openid User.Read' });
  const issued = await f.token({ grant_type: 'authorization_code', client_id: web.app.appId, client_secret: web.secret, code: fresh.location.searchParams.get('code'), redirect_uri: 'https://localhost:5001/signin-oidc' });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(decode(issued.body.access_token).azpacr, '1');
  assert.equal(issued.body.refresh_token, undefined);
});

test('device code flow waits for local approval and honours denial', async t => {
  const f = await entraFixture(t);
  const app = await publicApp(f);
  const start = await f.form(`/${tenant}/oauth2/v2.0/devicecode`, { client_id: app.appId, scope: 'User.Read offline_access' });
  assert.equal(start.status, 200);
  assert.match(start.body.user_code, /^[A-Z0-9]{9}$/);
  assert.equal(start.body.verification_uri, `${f.login}/globalstack/devicelogin`);
  assert.equal(start.body.interval, 5);
  assert.ok(start.body.message.includes(start.body.user_code));
  const poll = () => f.token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: app.appId, device_code: start.body.device_code });
  const pending = await poll();
  assert.deepEqual([pending.status, pending.body.error, pending.body.error_codes], [400, 'authorization_pending', [70016]]);
  const approve = await f.form('/globalstack/devicelogin', { user_code: start.body.user_code.toLowerCase() });
  assert.equal(approve.body.status, 'approved');
  const issued = await poll();
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(decode(issued.body.access_token).oid, f.authority.localUserId);
  assert.ok(issued.body.refresh_token);
  assert.equal((await poll()).body.error, 'invalid_grant');

  const second = await f.form(`/${tenant}/oauth2/v2.0/devicecode`, { client_id: app.appId, scope: 'User.Read' });
  await f.form('/globalstack/devicelogin', { user_code: second.body.user_code, decision: 'deny' });
  const declined = await f.token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: app.appId, device_code: second.body.device_code });
  assert.equal(declined.body.error, 'authorization_declined');
  const reuse = await f.form('/globalstack/devicelogin', { user_code: second.body.user_code });
  assert.equal(reuse.status, 400);

  const confidential = await f.confidentialApp('daemon');
  const third = await f.form(`/${tenant}/oauth2/v2.0/devicecode`, { client_id: confidential.app.appId, scope: 'User.Read' });
  await f.form('/globalstack/devicelogin', { user_code: third.body.user_code });
  const noSecret = await f.token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: confidential.app.appId, device_code: third.body.device_code });
  assert.deepEqual([noSecret.body.error, noSecret.body.error_codes], ['invalid_client', [7000218]]);
});

test('on-behalf-of exchanges a user token for a downstream delegated token', async t => {
  const f = await entraFixture(t);
  const scopeId = '0f0e0d0c-0b0a-4909-8807-060504030201';
  const middle = await f.confidentialApp('middle-tier', { api: { oauth2PermissionScopes: [{ id: scopeId, value: 'access_as_user', type: 'User', isEnabled: true }] } });
  await f.admin('PATCH', `/applications/${middle.app.id}`, { identifierUris: [`api://${middle.app.appId}`] });
  const downstreamScope = '1f0e0d0c-0b0a-4909-8807-060504030201';
  const downstream = await f.confidentialApp('downstream', { api: { oauth2PermissionScopes: [{ id: downstreamScope, value: 'Orders.Read', type: 'User', isEnabled: true }] } });
  await f.admin('PATCH', `/applications/${downstream.app.id}`, { identifierUris: [`api://${downstream.app.appId}`] });
  const client = await publicApp(f);
  const { verifier, challenge } = pkce();
  const auth = await authorize(f, { client_id: client.appId, response_type: 'code', redirect_uri: redirect, scope: `api://${middle.app.appId}/access_as_user`, code_challenge: challenge, code_challenge_method: 'S256' });
  const user = await f.token({ grant_type: 'authorization_code', client_id: client.appId, code: auth.location.searchParams.get('code'), redirect_uri: redirect, code_verifier: verifier });
  assert.equal(user.status, 200, JSON.stringify(user.body));
  assert.equal(decode(user.body.access_token).aud, middle.app.appId);
  assert.equal(decode(user.body.access_token).scp, 'access_as_user');
  assert.equal(user.body.scope, `api://${middle.app.appId}/access_as_user`);

  const obo = fields => f.token({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', requested_token_use: 'on_behalf_of', client_id: middle.app.appId,
    client_secret: middle.secret, assertion: user.body.access_token, scope: `api://${downstream.app.appId}/Orders.Read`, ...fields });
  const issued = await obo({});
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const claims = decode(issued.body.access_token);
  assert.deepEqual([claims.aud, claims.scp, claims.azp, claims.oid, claims.idtyp], [downstream.app.appId, 'Orders.Read', middle.app.appId, f.authority.localUserId, 'user']);

  const verify = createWorkloadClaimsVerifier({ trusts: [f.authority.trust], audiences: [downstream.app.appId] });
  const principal = await verify({ authorization: `Bearer ${issued.body.access_token}`, subscription });
  assert.deepEqual([principal.principal, principal.delegated, principal.client], [f.authority.localUserId, true, middle.app.appId]);

  const appOnly = await f.appToken(middle.app.appId, middle.secret, `api://${middle.app.appId}/.default`);
  assert.deepEqual([(await obo({ assertion: appOnly })).body.error, (await obo({ assertion: appOnly })).body.error_codes], ['invalid_grant', [50013]]);
  const other = await f.confidentialApp('not-the-audience');
  const wrongAudience = await obo({ client_id: other.app.appId, client_secret: other.secret });
  assert.equal(wrongAudience.body.error, 'invalid_grant');
  assert.equal((await obo({ client_secret: 'wrong' })).body.error_codes[0], 7000215);
  assert.equal((await obo({ scope: 'api://unknown-api/.default' })).body.error, 'invalid_resource');
});

test('delegated tokens include user app roles through groups, and refresh stops for deleted users', async t => {
  const f = await entraFixture(t);
  const roleId = '2a2b2c2d-2e2f-4a3b-8c3d-3e3f4a4b4c4d';
  const api = await f.confidentialApp('roles-api', { appRoles: [{ id: roleId, value: 'Reports.View', allowedMemberTypes: ['User'], isEnabled: true }],
    api: { oauth2PermissionScopes: [{ id: '3a2b2c2d-2e2f-4a3b-8c3d-3e3f4a4b4c4d', value: 'read', type: 'User', isEnabled: true }] }, groupMembershipClaims: 'SecurityGroup' });
  const user = await f.admin('POST', '/users', { accountEnabled: true, displayName: 'Ada', mailNickname: 'ada', userPrincipalName: `ada@${domain}`, passwordProfile: { password: 'Str0ng-Password!' } });
  const group = await f.admin('POST', '/groups', { displayName: 'Analysts', mailEnabled: false, mailNickname: 'analysts', securityEnabled: true });
  await f.admin('POST', `/groups/${group.id}/members/$ref`, { '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${user.id}` });
  await f.admin('POST', `/servicePrincipals/${api.sp.id}/appRoleAssignedTo`, { principalId: group.id, resourceId: api.sp.id, appRoleId: roleId });
  const client = await publicApp(f);
  const login = await f.token({ grant_type: 'password', client_id: client.appId, username: `ada@${domain}`, password: 'Str0ng-Password!', scope: `${api.app.appId}/read offline_access` });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const claims = decode(login.body.access_token);
  assert.deepEqual(claims.roles, ['Reports.View']);
  assert.deepEqual(claims.groups, [group.id]);
  assert.equal(claims.oid, user.id);

  const wrong = await f.token({ grant_type: 'password', client_id: client.appId, username: `ada@${domain}`, password: 'nope', scope: 'User.Read' });
  assert.deepEqual([wrong.status, wrong.body.error, wrong.body.error_codes], [400, 'invalid_grant', [50126]]);

  await f.admin('DELETE', `/users/${user.id}`);
  const refreshed = await f.token({ grant_type: 'refresh_token', client_id: client.appId, refresh_token: login.body.refresh_token });
  assert.deepEqual([refreshed.body.error, refreshed.body.error_codes], ['invalid_grant', [50034]]);
});
