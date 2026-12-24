import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFilter } from '../../azure-data-plane/src/entra-graph.mjs';
import { domain, entraFixture } from './entra-fixture.mjs';

const user = (name, extra = {}) => ({ accountEnabled: true, displayName: name, mailNickname: name.toLowerCase(), userPrincipalName: `${name.toLowerCase()}@${domain}`,
  passwordProfile: { password: 'Str0ng-Password!', forceChangePasswordNextSignIn: false }, ...extra });

test('Graph requires a Graph token and returns its error shape', async t => {
  const f = await entraFixture(t);
  const none = await f.call(null, 'GET', '/applications');
  assert.equal(none.status, 401);
  assert.equal(none.body.error.code, 'InvalidAuthenticationToken');
  assert.ok(none.body.error.innerError['request-id'] && none.body.error.innerError.date);
  const worker = await f.confidentialApp('worker');
  const storage = await f.appToken(worker.app.appId, worker.secret, 'https://storage.azure.com/.default');
  assert.equal((await f.call(storage, 'GET', '/applications')).status, 401);
  const other = await entraFixture(t);
  assert.equal((await f.call(await other.adminToken(), 'GET', '/applications')).status, 401);

  const unprivileged = await f.appToken(worker.app.appId, worker.secret);
  const denied = await f.call(unprivileged, 'GET', '/users');
  assert.deepEqual([denied.status, denied.body.error.code, denied.body.error.message], [403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.']);
  const me = await f.call(unprivileged, 'GET', '/me');
  assert.equal(me.status, 400);
  assert.match(me.body.error.message, /delegated authentication flow/);

  const missing = await f.call(await f.adminToken(), 'GET', '/applications/99999999-9999-4999-8999-999999999999');
  assert.deepEqual([missing.status, missing.body.error.code], [404, 'Request_ResourceNotFound']);
});

test('application roles gate Graph operations by permission', async t => {
  const f = await entraFixture(t);
  const reader = await f.confidentialApp('reader');
  await f.grantGraphRole(reader.sp.id, 'Application.Read.All');
  const readToken = await f.appToken(reader.app.appId, reader.secret);
  assert.equal((await f.call(readToken, 'GET', '/applications')).status, 200);
  assert.equal((await f.call(readToken, 'POST', '/applications', { displayName: 'x' })).status, 403);
  assert.equal((await f.call(readToken, 'GET', '/users')).status, 403);

  const writer = await f.confidentialApp('writer');
  await f.grantGraphRole(writer.sp.id, 'User.ReadWrite.All');
  const writeToken = await f.appToken(writer.app.appId, writer.secret);
  const created = await f.call(writeToken, 'POST', '/users', user('Grace'));
  assert.equal(created.status, 201);
  assert.equal((await f.call(writeToken, 'GET', '/groups')).status, 403);
  assert.equal((await f.call(writeToken, 'DELETE', `/users/${created.body.id}`)).status, 204);

  const assigned = await f.admin('GET', `/servicePrincipals/${reader.sp.id}/appRoleAssignments`);
  assert.equal(assigned.value.length, 1);
  await f.admin('DELETE', `/servicePrincipals/${reader.sp.id}/appRoleAssignments/${assigned.value[0].id}`);
  assert.equal((await f.call(await f.appToken(reader.app.appId, reader.secret), 'GET', '/applications')).status, 403);
});

test('applications support create, read, update, delete and password credentials', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  const created = await f.call(token, 'POST', '/applications', { displayName: 'inventory', signInAudience: 'AzureADMyOrg' });
  assert.equal(created.status, 201);
  assert.match(created.body['@odata.context'], /\$metadata#applications\/\$entity$/);
  const app = created.body;
  assert.deepEqual(app.passwordCredentials, []);
  assert.equal((await f.call(token, 'PATCH', `/applications/${app.id}`, { displayName: 'inventory-v2', identifierUris: [`api://${app.appId}`] })).status, 204);
  const read = await f.call(token, 'GET', `/applications/${app.id}?$select=displayName,identifierUris`);
  assert.deepEqual(Object.keys(read.body).sort(), ['@odata.context', 'displayName', 'identifierUris']);
  assert.equal(read.body.displayName, 'inventory-v2');
  assert.equal((await f.call(token, 'GET', `/applications(appId='${app.appId}')`)).body.id, app.id);

  const clash = await f.call(token, 'POST', '/applications', { displayName: 'dup' });
  const clashPatch = await f.call(token, 'PATCH', `/applications/${clash.body.id}`, { identifierUris: [`api://${app.appId}`] });
  assert.deepEqual([clashPatch.status, clashPatch.body.error.code], [400, 'Request_BadRequest']);
  assert.equal((await f.call(token, 'PATCH', `/applications/${app.id}`, { passwordCredentials: [] })).status, 400);
  assert.equal((await f.call(token, 'POST', '/applications', { displayName: 'x', bogus: 1 })).status, 400);

  const password = await f.call(token, 'POST', `/applications/${app.id}/addPassword`, { passwordCredential: { displayName: 'ci' } });
  assert.equal(password.status, 200);
  assert.ok(password.body.secretText.length >= 32);
  assert.equal(password.body.hint, password.body.secretText.slice(0, 3));
  const listed = await f.call(token, 'GET', `/applications/${app.id}`);
  assert.equal(listed.body.passwordCredentials[0].secretText, null);
  assert.ok(!JSON.stringify(listed.body).includes(password.body.secretText));

  await f.admin('POST', '/servicePrincipals', { appId: app.appId });
  assert.equal((await f.token({ grant_type: 'client_credentials', client_id: app.appId, client_secret: password.body.secretText, scope: 'https://graph.microsoft.com/.default' })).status, 200);
  assert.equal((await f.call(token, 'POST', `/applications/${app.id}/removePassword`, { keyId: password.body.keyId })).status, 204);
  const revoked = await f.token({ grant_type: 'client_credentials', client_id: app.appId, client_secret: password.body.secretText, scope: 'https://graph.microsoft.com/.default' });
  assert.deepEqual(revoked.body.error_codes, [7000215]);

  assert.equal((await f.call(token, 'DELETE', `/applications/${app.id}`)).status, 204);
  assert.equal((await f.call(token, 'GET', `/applications/${app.id}`)).status, 404);
  assert.equal((await f.call(token, 'GET', `/servicePrincipals(appId='${app.appId}')`)).status, 404);
});

test('service principals, app role assignments and appRoleAssignedTo', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  const roleId = '4a4b4c4d-4e4f-4a5b-8c5d-5e5f6a6b6c6d';
  const api = await f.admin('POST', '/applications', { displayName: 'api', appRoles: [{ id: roleId, value: 'Data.Read', allowedMemberTypes: ['Application', 'User'], isEnabled: true }] });
  const sp = await f.call(token, 'POST', '/servicePrincipals', { appId: api.appId });
  assert.equal(sp.status, 201);
  assert.equal(sp.body.appRoles[0].value, 'Data.Read');
  assert.ok(sp.body.servicePrincipalNames.includes(api.appId));
  const duplicate = await f.call(token, 'POST', '/servicePrincipals', { appId: api.appId });
  assert.equal(duplicate.status, 409);
  const orphan = await f.call(token, 'POST', '/servicePrincipals', { appId: '99999999-9999-4999-8999-999999999999' });
  assert.equal(orphan.status, 400);

  const client = await f.confidentialApp('client');
  const badRole = await f.call(token, 'POST', `/servicePrincipals/${sp.body.id}/appRoleAssignedTo`, { principalId: client.sp.id, resourceId: sp.body.id, appRoleId: '99999999-9999-4999-8999-999999999999' });
  assert.equal(badRole.status, 400);
  const mismatched = await f.call(token, 'POST', `/servicePrincipals/${client.sp.id}/appRoleAssignments`, { principalId: sp.body.id, resourceId: sp.body.id, appRoleId: roleId });
  assert.equal(mismatched.status, 400);
  const assigned = await f.call(token, 'POST', `/servicePrincipals/${client.sp.id}/appRoleAssignments`, { principalId: client.sp.id, resourceId: sp.body.id, appRoleId: roleId });
  assert.equal(assigned.status, 201);
  assert.deepEqual([assigned.body.principalType, assigned.body.resourceDisplayName, assigned.body.principalDisplayName], ['ServicePrincipal', 'api', 'client']);
  assert.equal((await f.call(token, 'POST', `/servicePrincipals/${client.sp.id}/appRoleAssignments`, { principalId: client.sp.id, resourceId: sp.body.id, appRoleId: roleId })).status, 400);
  const assignedTo = await f.call(token, 'GET', `/servicePrincipals/${sp.body.id}/appRoleAssignedTo`);
  assert.deepEqual(assignedTo.body.value.map(item => item.principalId), [client.sp.id]);
  assert.equal((await f.call(token, 'DELETE', `/servicePrincipals/${sp.body.id}/appRoleAssignedTo/${assigned.body.id}`)).status, 204);
  assert.equal((await f.call(token, 'GET', `/servicePrincipals/${sp.body.id}/appRoleAssignedTo`)).body.value.length, 0);
  const graphSp = await f.graphPrincipal();
  assert.equal((await f.call(token, 'DELETE', `/servicePrincipals/${graphSp.id}`)).status, 403);
});

test('users support create, get by id or UPN, list and delete with Graph validation', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  const created = await f.call(token, 'POST', '/users', user('Alan', { jobTitle: 'Engineer' }));
  assert.equal(created.status, 201);
  assert.equal(created.body.passwordProfile, undefined);
  assert.equal(created.body.jobTitle, 'Engineer');
  const byName = await f.call(token, 'GET', `/users/alan@${domain}`);
  assert.equal(byName.body.id, created.body.id);
  assert.equal(byName.body.accountEnabled, undefined);
  assert.equal((await f.call(token, 'GET', `/users/${created.body.id}?$select=accountEnabled,id`)).body.accountEnabled, true);
  const duplicate = await f.call(token, 'POST', '/users', user('Alan'));
  assert.deepEqual([duplicate.status, duplicate.body.error.code], [400, 'Request_BadRequest']);
  assert.match(duplicate.body.error.message, /userPrincipalName already exists/);
  assert.match((await f.call(token, 'POST', '/users', user('Weak', { passwordProfile: { password: 'weak' } }))).body.error.message, /password complexity/);
  assert.match((await f.call(token, 'POST', '/users', user('Away', { userPrincipalName: 'away@example.com' }))).body.error.message, /verified domain/);
  assert.equal((await f.call(token, 'POST', '/users', { displayName: 'x' })).status, 400);
  assert.equal((await f.call(token, 'DELETE', `/users/${created.body.id}`)).status, 204);
  assert.equal((await f.call(token, 'GET', `/users/${created.body.id}`)).status, 404);
  assert.equal((await f.call(token, 'DELETE', `/users/${created.body.id}`)).status, 404);
});

test('OData $filter, $select, $top and nextLink paging over collections', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  for (const name of ['Alpha', 'Albert', 'Bravo', 'Alice', 'Charlie']) await f.admin('POST', '/users', user(name));
  const filtered = await f.call(token, 'GET', `/users?$filter=${encodeURIComponent("startsWith(displayName,'al')")}&$select=displayName`);
  assert.deepEqual(filtered.body.value.map(item => item.displayName), ['Alpha', 'Albert', 'Alice']);
  assert.deepEqual(Object.keys(filtered.body.value[0]), ['displayName']);
  const equal = await f.call(token, 'GET', `/users?$filter=${encodeURIComponent(`userPrincipalName eq 'BRAVO@${domain}'`)}`);
  assert.deepEqual(equal.body.value.map(item => item.displayName), ['Bravo']);
  const combined = await f.call(token, 'GET', `/users?$filter=${encodeURIComponent("startsWith(displayName,'A') and displayName ne 'Alice'")}`);
  assert.deepEqual(combined.body.value.map(item => item.displayName), ['Alpha', 'Albert']);

  const seen = [];
  let next = `/users?$top=2&$select=displayName`;
  let pages = 0;
  while (next) {
    const page = await f.call(token, 'GET', next);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.ok(page.body.value.length <= 2);
    seen.push(...page.body.value.map(item => item.displayName));
    next = page.body['@odata.nextLink'] ?? null;
    if (next) assert.match(next, /^http:\/\/127\.0\.0\.1:\d+\/v1\.0\/users\?.*%24skiptoken=/);
    pages += 1;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen.sort(), ['Albert', 'Alice', 'Alpha', 'Bravo', 'Charlie', 'Local Developer']);

  const app = await f.admin('POST', '/applications', { displayName: 'filtered', identifierUris: ['api://filtered-api'] });
  const any = await f.call(token, 'GET', `/applications?$filter=${encodeURIComponent("identifierUris/any(x:x eq 'api://filtered-api')")}`);
  assert.deepEqual(any.body.value.map(item => item.id), [app.id]);
  const byAppId = await f.call(token, 'GET', `/servicePrincipals?$filter=${encodeURIComponent("appId eq '00000003-0000-0000-c000-000000000000'")}&$select=id,appRoles`);
  assert.equal(byAppId.body.value.length, 1);

  const bad = await f.call(token, 'GET', `/users?$filter=${encodeURIComponent("displayName gt 'A'")}`);
  assert.deepEqual([bad.status, bad.body.error.code], [400, 'Request_UnsupportedQuery']);
  assert.equal((await f.call(token, 'GET', '/users?$top=0')).status, 400);
  assert.equal((await f.call(token, 'GET', '/users?$top=1000')).status, 400);
  assert.equal((await f.call(token, 'GET', '/users?$orderby=displayName')).status, 400);
  assert.equal((await f.call(token, 'GET', '/users?$skiptoken=garbage')).status, 400);
  const counted = await f.call(token, 'GET', '/users?$count=true&$top=1', null, { consistencylevel: 'eventual' });
  assert.equal(counted.body['@odata.count'], 6);
});

test('filter parser handles nesting, quoting and rejects unsupported syntax', () => {
  const match = parseFilter("(displayName eq 'O''Brien' or startsWith(mail,'x')) and accountEnabled eq true");
  assert.equal(match({ displayName: "o'brien", accountEnabled: true }), true);
  assert.equal(match({ displayName: "o'brien", accountEnabled: false }), false);
  assert.equal(parseFilter('mail eq null')({ mail: null }), true);
  assert.equal(parseFilter("not startsWith(displayName,'a')")({ displayName: 'b' }), true);
  for (const text of ["displayName eq", "endsWith(mail,'x')", "displayName eq 'a' xor", "tags/any(x:y eq 'a')", "a eq 'b')"]) {
    assert.throws(() => parseFilter(text), error => error.code === 'Request_UnsupportedQuery', text);
  }
});

test('groups manage members by reference and answer transitive membership', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  const ada = await f.admin('POST', '/users', user('Ada'));
  const outer = await f.call(token, 'POST', '/groups', { displayName: 'Engineering', mailEnabled: false, mailNickname: 'eng', securityEnabled: true });
  assert.equal(outer.status, 201);
  const inner = await f.admin('POST', '/groups', { displayName: 'Platform', mailEnabled: false, mailNickname: 'platform', securityEnabled: true,
    'members@odata.bind': [`https://graph.microsoft.com/v1.0/users/${ada.id}`] });
  assert.equal((await f.call(token, 'POST', '/groups', { displayName: 'Mail', mailEnabled: true, mailNickname: 'mail', securityEnabled: true })).status, 400);
  const ref = id => ({ '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${id}` });
  assert.equal((await f.call(token, 'POST', `/groups/${outer.body.id}/members/$ref`, ref(inner.id))).status, 204);
  const again = await f.call(token, 'POST', `/groups/${outer.body.id}/members/$ref`, ref(inner.id));
  assert.deepEqual([again.status, again.body.error.code], [400, 'Request_BadRequest']);
  assert.equal((await f.call(token, 'POST', `/groups/${outer.body.id}/members/$ref`, ref('99999999-9999-4999-8999-999999999999'))).status, 404);
  assert.equal((await f.call(token, 'POST', `/groups/${outer.body.id}/members/$ref`, ref(outer.body.id))).status, 400);

  const direct = await f.call(token, 'GET', `/groups/${outer.body.id}/members`);
  assert.deepEqual(direct.body.value.map(item => [item['@odata.type'], item.id]), [['#microsoft.graph.group', inner.id]]);
  const transitive = await f.call(token, 'GET', `/groups/${outer.body.id}/transitiveMembers`);
  assert.deepEqual(transitive.body.value.map(item => item.id).sort(), [inner.id, ada.id].sort());
  const check = await f.call(token, 'POST', `/users/${ada.id}/checkMemberGroups`, { groupIds: [outer.body.id, inner.id, '99999999-9999-4999-8999-999999999999'] });
  assert.deepEqual(check.body.value.sort(), [outer.body.id, inner.id].sort());
  assert.deepEqual((await f.call(token, 'GET', `/users/${ada.id}/memberOf`)).body.value.map(item => item.id), [inner.id]);
  assert.equal((await f.call(token, 'GET', `/users/${ada.id}/transitiveMemberOf`)).body.value.length, 2);

  assert.equal((await f.call(token, 'POST', `/groups/${outer.body.id}/members/$ref`, ref(ada.id))).status, 204);
  assert.equal((await f.call(token, 'POST', `/groups/${inner.id}/members/$ref`, ref(outer.body.id))).status, 204);
  assert.equal((await f.call(token, 'GET', `/groups/${outer.body.id}/transitiveMembers`)).body.value.length, 3);
  assert.equal((await f.call(token, 'DELETE', `/groups/${outer.body.id}/members/${inner.id}/$ref`)).status, 204);
  assert.equal((await f.call(token, 'DELETE', `/groups/${outer.body.id}/members/${inner.id}/$ref`)).status, 404);
  assert.equal((await f.call(token, 'DELETE', `/groups/${inner.id}`)).status, 204);
  assert.deepEqual((await f.call(token, 'GET', `/users/${ada.id}/transitiveMemberOf`)).body.value.map(item => item.id), [outer.body.id]);
});

test('/me and delegated scopes authorize the signed-in user', async t => {
  const f = await entraFixture(t);
  const client = await f.admin('POST', '/applications', { displayName: 'cli', isFallbackPublicClient: true });
  await f.admin('POST', '/servicePrincipals', { appId: client.appId });
  const signIn = async scope => {
    const result = await f.token({ grant_type: 'password', client_id: client.appId, username: `localdev@${domain}`, password: 'Local-Dev-Passw0rd', scope });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.access_token;
  };
  const basic = await signIn('User.Read');
  const me = await f.call(basic, 'GET', '/me?$select=displayName,userPrincipalName');
  assert.deepEqual([me.status, me.body.displayName], [200, 'Local Developer']);
  assert.equal((await f.call(basic, 'GET', '/users')).status, 403);
  assert.equal((await f.call(basic, 'GET', '/me/transitiveMemberOf')).status, 200);
  const admin = await signIn('https://graph.microsoft.com/User.ReadWrite.All');
  assert.equal((await f.call(admin, 'POST', '/users', user('Delegated'))).status, 201);
  assert.equal((await f.call(admin, 'GET', '/applications')).status, 403);
});

test('application registration rejects unsafe redirect URI schemes on publicClient', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  for (const uri of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)']) {
    const res = await f.call(token, 'POST', '/applications', { displayName: 'bad-client', publicClient: { redirectUris: [uri] } });
    assert.equal(res.status, 400, uri);
  }
  const ok = await f.call(token, 'POST', '/applications', { displayName: 'native-client', publicClient: { redirectUris: ['myapp://auth/callback'] } });
  assert.equal(ok.status, 201);
});

test('unsafe redirect URI schemes are rejected on every platform regardless of case', async t => {
  const f = await entraFixture(t);
  const token = await f.adminToken();
  const before = (await f.call(token, 'GET', '/applications')).body.value.length;
  for (const platform of ['web', 'spa', 'publicClient']) {
    for (const uri of ['JavaScript:alert(1)', 'DATA:text/html,x', 'VBScript:msgbox(1)', ' javascript:alert(1)']) {
      const res = await f.call(token, 'POST', '/applications', { displayName: 'bad-client', [platform]: { redirectUris: [uri] } });
      assert.equal(res.status, 400, `${platform} ${uri}`);
      assert.match(res.body.error.message, /redirectUris/);
    }
  }
  assert.equal((await f.call(token, 'GET', '/applications')).body.value.length, before);
});
