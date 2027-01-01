import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { databricksResourceAppId } from '../../azure-data-plane/src/databricks-workspace.mjs';
import { emulator, group, provider, send, subscriptionId } from './support/limited-emulator.mjs';

const tenant = '00000000-0000-0000-0000-000000000000', arm = 'https://management.azure.com';
const administrator = { id: '11111111-1111-1111-1111-111111111111', secret: randomBytes(24).toString('hex') };
const settings = { GLOBALSTACK_ROLE_CHECKS: 'true', GLOBALSTACK_AZURE_CLIENT_SECRET: administrator.secret, GLOBALSTACK_AZURE_ACCESS_TOKEN: randomBytes(24).toString('hex') };
const role = guid => `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${guid}`;
const roles = { owner: '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', contributor: 'b24988ac-6180-42a0-ab88-20f7382dd24c', reader: 'acdd72a7-3385-48ef-bd42-f606fba81ae7',
  uaa: '18d7d88d-d35e-4fb5-a5c3-7773c20a72d9' };
const vm = provider('Microsoft.Compute/virtualMachines/worker'), account = provider('Microsoft.Storage/storageAccounts/rolechecks');
const accountBody = { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };
const identities = provider('Microsoft.ManagedIdentity/userAssignedIdentities');
const compareFullAddress = (actual, endpointUrl) =>
  assert.ok(isDeepStrictEqual(actual, { endpointUrl }), 'The Event Grid full address response differs.');

async function start(t, extra = {}) {
  const env = await emulator(t, { ...settings, ...extra });
  const form = (listener, path, fields) => send(env.ports[listener], 'POST', path, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  env.signIn = (fields, scope = `${arm}/.default`) => form('entra', `/${tenant}/oauth2/v2.0/token`, { grant_type: 'client_credentials', scope, ...fields });
  env.token = async (client, scope) => {
    const answer = await env.signIn({ client_id: client.id, client_secret: client.secret }, scope);
    assert.equal(answer.status, 200, answer.text);
    return answer.json.access_token;
  };
  env.form = form;
  env.as = (bearer, method, path, version = '2023-05-01', body) => send(env.ports.arm, method, `${path}?api-version=${version}`,
    { headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  env.graph = (bearer, method, path, body) => send(env.ports.graph, method, `/v1.0/${path}`, { headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  // What the how-to in docs/evaluation/role-checks.md does.
  env.identity = async () => {
    const directory = await env.token(administrator, 'https://graph.microsoft.com/.default');
    const app = (await env.graph(directory, 'POST', 'applications', { displayName: 'agent' })).json;
    const principal = (await env.graph(directory, 'POST', 'servicePrincipals', { appId: app.appId })).json;
    const secret = (await env.graph(directory, 'POST', `applications/${app.id}/addPassword`, {})).json;
    return { id: app.appId, secret: secret.secretText, principal: principal.id };
  };
  env.grant = (principalId, guid, scope = group) => env.ok('PUT', `${scope}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`, '2022-04-01',
    { properties: { roleDefinitionId: role(guid), principalId, principalType: 'ServicePrincipal' } });
  return env;
}

async function createReadyAccount(env, version) {
  await env.ok('PUT', account, version, accountBody);
  for (let read = 0; read < 10; read += 1) {
    const { json } = await env.ok('GET', account, version);
    if (json.properties.provisioningState === 'Succeeded') return;
    if (read < 9) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The storage account did not finish provisioning.');
}

test('role checks refuse to start without an administrator secret of their own', () => {
  const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
  for (const [change, message] of [[{ GLOBALSTACK_AZURE_CLIENT_SECRET: undefined, ARM_CLIENT_SECRET: administrator.secret }, /GLOBALSTACK_AZURE_CLIENT_SECRET/], [{ GLOBALSTACK_AZURE_CLIENT_SECRET: 'globalstack' }, /GLOBALSTACK_AZURE_CLIENT_SECRET/],
    [{ GLOBALSTACK_AZURE_ACCESS_TOKEN: 'globalstack-local-token' }, /GLOBALSTACK_AZURE_ACCESS_TOKEN/], [{ GLOBALSTACK_ROLE_CHECKS: 'yes' }, /must be "true" or "off"/]]) {
    const run = spawnSync(process.execPath, [server], { env: { PATH: process.env.PATH, HOME: process.env.HOME, GLOBALSTACK_ARM_PORT: '0', ...settings, ...change }, timeout: 60_000, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, message);
  }
});

test('an identity of the local directory has only the roles it is given, also after a restore and a reset', async t => {
  const env = await start(t);
  const agent = await env.identity();
  let bearer = await env.token(agent);
  await env.ok('PUT', account, '2023-05-01', accountBody);
  assert.deepEqual((await env.as(bearer, 'GET', '/subscriptions')).json, { value: [], count: { type: 'Total', value: 0 } });
  assert.equal((await env.as(bearer, 'GET', '/providers/Microsoft.Resources/operations')).status, 200);
  const denied = async (method, path, action, scope = path, version, body) => {
    const answer = await env.as(bearer, method, path, version, body);
    assert.deepEqual([answer.status, answer.json.error], [403, { code: 'AuthorizationFailed', message: `The client '${agent.id}' with object id '${agent.principal}' does not have authorization `
      + `to perform action '${action}' over scope '${scope}' or the scope is invalid. If access was recently granted, please refresh your credentials.` }], `${method} ${path}`);
  };
  const subscription = `/subscriptions/${subscriptionId}`;
  await denied('GET', subscription, 'Microsoft.Resources/subscriptions/read');
  await denied('GET', `${subscription}/resourcegroups`, 'Microsoft.Resources/subscriptions/resourcegroups/read', subscription);
  await denied('GET', account, 'Microsoft.Storage/storageAccounts/read');
  await denied('GET', provider('Microsoft.Storage/storageAccounts'), 'Microsoft.Storage/storageAccounts/read', provider('Microsoft.Storage'));
  await denied('GET', `${subscription}/providers/Microsoft.Storage/storageAccounts`, 'Microsoft.Storage/storageAccounts/read', subscription);
  await denied('GET', `${subscription}/providers/Microsoft.Insights/eventtypes/management/values`, 'Microsoft.Insights/eventtypes/values/read', subscription);
  await denied('GET', provider('Microsoft.Authorization/roleAssignments'), 'Microsoft.Authorization/roleAssignments/read', provider('Microsoft.Authorization'));
  await denied('PUT', provider('Microsoft.Storage/storageAccounts/BAD_NAME'), 'Microsoft.Storage/storageAccounts/write', undefined, undefined, {});
  await denied('GET', provider('Microsoft.Nope/things/x'), 'Microsoft.Nope/things/read');

  await env.grant(agent.principal, roles.reader);
  assert.equal((await env.as(bearer, 'GET', '/subscriptions')).json.value.length, 1);
  const works = async () => {
    assert.equal((await env.as(bearer, 'GET', account)).status, 200);
    await denied('POST', `${account}/listKeys`, 'Microsoft.Storage/storageAccounts/listKeys/action', account);
    await denied('PUT', account, 'Microsoft.Storage/storageAccounts/write', undefined, undefined, accountBody);
  };
  await works();

  assert.equal((await env.grader('/summary')).json.features.entraDataPlaneTrust, true);
  const saved = await env.grader('/snapshots/start', 'PUT');
  assert.ok(saved.status < 300, saved.text);
  assert.ok(!saved.json.notCaptured.some(item => item.includes('directory objects')));
  assert.equal((await env.grader('/reset', 'POST')).status, 200);
  assert.equal((await env.signIn({ client_id: agent.id, client_secret: agent.secret })).status, 400);
  assert.equal((await env.as('globalstack-local-token', 'GET', group)).status, 401);
  assert.equal((await env.arm('GET', group, '2022-09-01')).status, 404);
  assert.equal((await env.grader('/snapshots/start/restore', 'POST')).status, 200);
  assert.equal((await env.as(bearer, 'GET', account)).status, 401, 'a token from before the reset');
  bearer = await env.token(agent);
  await works();
});

test('lists hold what the caller may read, and a caller without a role gets no list', async t => {
  const env = await start(t);
  const agent = await env.identity(), bearer = await env.token(agent), subscription = `/subscriptions/${subscriptionId}`;
  const other = `${group}-other`, hidden = `${other}/providers/Microsoft.Storage/storageAccounts/hiddendata`;
  await env.ok('PUT', other, '2022-09-01', { location: 'eastus' });
  await env.ok('PUT', hidden, '2023-05-01', accountBody);
  await env.ok('PUT', account, '2023-05-01', accountBody);
  const lists = [`${subscription}/resourcegroups`, `${subscription}/resources`, `${subscription}/providers/Microsoft.Storage/storageAccounts`,
    `${group}/resources`, provider('Microsoft.Storage/storageAccounts')];
  const ids = async path => { const { status, json } = await env.as(bearer, 'GET', path); return [status, json.value?.map(item => item.id.toLowerCase())]; };
  for (const path of [...lists, subscription]) assert.equal((await env.as(bearer, 'GET', path)).status, 403, path);

  // A role that reads no resource, such as Storage Blob Data Reader, leaves the lists empty.
  const blobReader = await env.grant(agent.principal, '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1');
  for (const path of lists) assert.deepEqual(await ids(path), [200, []], path);
  assert.deepEqual((await env.as(bearer, 'GET', provider('Microsoft.Authorization/roleAssignments'), '2022-04-01')).json, { value: [] });
  assert.equal((await env.as(bearer, 'GET', group)).status, 403);
  assert.equal((await env.as(bearer, 'GET', `${other}/resources`)).status, 403);
  await env.ok('DELETE', blobReader.json.id, '2022-04-01');

  await env.grant(agent.principal, roles.contributor);
  assert.deepEqual(await ids(lists[0]), [200, [group.toLowerCase()]]);
  for (const path of lists.slice(1)) {
    const [status, found] = await ids(path);
    assert.deepEqual([status, found.filter(id => id.includes('/microsoft.storage/'))], [200, [account.toLowerCase()]], path);
    assert.ok(found.every(id => id.startsWith(`${group.toLowerCase()}/`)), path);
  }
  assert.equal((await env.as(bearer, 'GET', subscription)).status, 200);
  assert.equal((await env.as(bearer, 'GET', other)).status, 403);
  const encoded = group.replace('shape', 'demo(1)'), named = `${encoded}/providers/Microsoft.Storage/storageAccounts/encoded`;
  await env.ok('PUT', encoded, '2022-09-01', { location: 'eastus' });
  await env.ok('PUT', named, '2023-05-01', accountBody);
  await env.grant(agent.principal, roles.reader, named);
  for (const name of ['demo(1)', 'demo%281%29']) assert.ok((await ids(`${group.replace('shape', name)}/resources`))[1]?.includes(named.toLowerCase()), name);
  await env.ok('PUT', `${encoded}/providers/Microsoft.Storage/storageAccounts/adjacent`, '2023-05-01', accountBody);
  const page = await send(env.ports.arm, 'GET', `${encoded}/resources?api-version=2023-05-01&$top=1`, { headers: { authorization: `Bearer ${bearer}` } });
  assert.deepEqual([page.json.value.map(item => item.id.toLowerCase()), 'nextLink' in page.json], [[named.toLowerCase()], true], 'its own role assignment is on the next page');
  assert.equal((await env.as(bearer, 'GET', provider('Microsoft.Storage/storageAccounts/gsnothere0'))).status, 404);
  assert.equal((await env.as(bearer, 'DELETE', provider('Microsoft.Storage/storageAccounts/gsnothere0'))).status, 204);
  assert.equal((await env.as(bearer, 'PUT', provider('Microsoft.Storage/storageAccounts/BAD_NAME'), '2023-05-01', accountBody)).status, 400);
  assert.equal((await env.as(bearer, 'PUT', provider(`Microsoft.Authorization/roleAssignments/${randomUUID()}`), '2022-04-01',
    { properties: { roleDefinitionId: role(roles.owner), principalId: agent.principal } })).status, 403);
});

test('the local routes are for the administrator, except the public ones', async t => {
  const env = await start(t, { GLOBALSTACK_GRADER_PORT: 'off' });
  const agent = await env.identity();
  await env.grant(agent.principal, roles.owner);
  const bearer = await env.token(agent);
  for (const path of ['policy/report', 'policy/events', 'snapshots', 'state']) {
    assert.equal((await env.as(settings.GLOBALSTACK_AZURE_ACCESS_TOKEN, 'GET', `/_globalstack/${path}`)).status, 200, path);
  }
  // The last one stands for a route that is added later.
  for (const path of ['policy/report', 'policy/events', 'snapshots', 'state', 'not-there-yet']) {
    for (const method of ['GET', 'HEAD', 'POST']) assert.equal((await env.as(bearer, method, `/_globalstack/${path}`)).status, 403, `${method} ${path}`);
  }
  for (const path of ['health', 'capabilities', 'coverage']) assert.equal((await env.as(bearer, 'GET', `/_globalstack/${path}`)).status, 200, path);
  assert.equal((await env.as(bearer, 'GET', '/subscriptions')).status, 200, 'a read of Azure outside a subscription');
  const exported = token => spawnSync(process.execPath, [fileURLToPath(new URL('../../../bin/globalstack.mjs', import.meta.url)), 'state', 'export', '-', '--endpoint', `http://127.0.0.1:${env.ports.arm}`],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, GLOBALSTACK_AZURE_ACCESS_TOKEN: token } });
  assert.equal(exported(settings.GLOBALSTACK_AZURE_ACCESS_TOKEN).status, 0);
  assert.equal(exported(bearer).status, 1);
});

test('whoever starts an operation can poll it, and nobody else without a role', async t => {
  const env = await start(t);
  const [agent, other] = [await env.identity(), await env.identity()];
  for (const { principal } of [agent, other]) await env.grant(principal, roles.contributor);
  const [bearer, stranger] = [await env.token(agent), await env.token(other)];
  const poll = (token, address) => send(env.ports.arm, 'GET', address.pathname + address.search, { headers: { authorization: `Bearer ${token}` } });
  const vnet = provider('Microsoft.Network/virtualNetworks/polled'), rules = provider('Microsoft.Network/networkSecurityGroups/polled');
  for (const [method, path, version, body] of [['PUT', account, '2023-05-01', accountBody],
    ['PUT', provider('Microsoft.App/managedEnvironments/polled'), '2024-03-01', { location: 'eastus', properties: {} }],
    ['PUT', vnet, '2024-05-01', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } }],
    ['PUT', rules, '2024-05-01', { location: 'eastus', properties: {} }], ['DELETE', rules, '2024-05-01'], ['DELETE', group, '2022-09-01']]) {
    const answer = await env.as(bearer, method, path, version, body);
    assert.ok(answer.status < 300, `${path}: ${answer.text}`);
    const addresses = ['azure-asyncoperation', 'location'].map(name => answer.headers[name]).filter(Boolean).map(value => new URL(value));
    if (path !== vnet) assert.ok(addresses.length, `${method} ${path}`);
    for (const address of addresses) {
      assert.ok((await poll(bearer, address)).status < 300, address.pathname);
      if (address.pathname.toLowerCase().startsWith(`/subscriptions/${subscriptionId}/providers/microsoft.resources/`)) assert.equal((await poll(stranger, address)).status, 403, address.pathname);
    }
  }
  // A deployment is polled by its name, which another caller can use again, so that takes a role.
  await env.ok('PUT', group, '2022-09-01', { location: 'eastus' });
  const late = await env.identity(), assignment = (await env.grant(late.principal, roles.contributor)).json.id, lateToken = await env.token(late);
  const path = provider('Microsoft.Resources/deployments/polled');
  const started = await env.as(lateToken, 'PUT', path, '2022-09-01', { properties: { mode: 'Incremental', template: { resources: [
    { type: 'Microsoft.KeyVault/vaults/secrets', apiVersion: '2023-07-01', name: 'absent/one', properties: { value: 'x' } }] } } });
  assert.ok(started.status < 300, started.text);
  const progress = new URL(started.headers['azure-asyncoperation']);
  assert.equal((await poll(lateToken, progress)).status, 200);
  await env.ok('DELETE', assignment, '2022-04-01');
  assert.equal((await poll(lateToken, progress)).status, 403);
  assert.equal((await env.as(lateToken, 'GET', path, '2022-09-01')).status, 403);
});

test('a parent and child with one name do not hide a lock or a role assignment from the checks', async t => {
  const env = await start(t);
  const agent = await env.identity(), bearer = await env.token(agent);
  await env.grant(agent.principal, roles.contributor);
  const cosmos = provider('Microsoft.DocumentDB/databaseAccounts/samename'), database = `${cosmos}/sqlDatabases/samename`;
  await env.ok('PUT', cosmos, '2024-05-15', { location: 'eastus', properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'eastus', failoverPriority: 0 }] } });
  await env.ok('PUT', database, '2024-05-15', { properties: { resource: { id: 'samename' } } });
  const lock = `${database}/providers/Microsoft.Authorization/locks/keep`, properties = { level: 'CanNotDelete' };
  const assignment = `${database}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
  for (const [method, path, version, body] of [['PUT', lock, '2020-05-01', { properties }], ['DELETE', lock, '2020-05-01'],
    ['PUT', assignment, '2022-04-01', { properties: { roleDefinitionId: role(roles.owner), principalId: agent.principal, principalType: 'ServicePrincipal' } }]]) {
    const answer = await env.as(bearer, method, path, version, body);
    assert.deepEqual([answer.status, answer.json.error?.code], [403, 'AuthorizationFailed'], `${method} ${path}`);
  }
  assert.equal((await env.ok('PUT', lock, '2020-05-01', { properties })).json.id.toLowerCase(), lock.toLowerCase());
});

test('the activity log names the limited caller and is not shown to it without a role on the subscription', async t => {
  const env = await start(t);
  const agent = await env.identity(), bearer = await env.token(agent);
  await env.grant(agent.principal, roles.contributor);
  assert.ok((await env.as(bearer, 'PUT', account, '2023-05-01', accountBody)).status < 300);
  const assignment = provider(`Microsoft.Authorization/roleAssignments/${randomUUID()}`);
  assert.equal((await env.as(bearer, 'PUT', assignment, '2022-04-01', { properties: { roleDefinitionId: role(roles.owner), principalId: agent.principal } })).status, 403);
  const filter = encodeURIComponent(`eventTimestamp ge '${new Date(Date.now() - 3600000).toISOString()}' and caller eq '${agent.principal}'`);
  const log = `/subscriptions/${subscriptionId}/providers/Microsoft.Insights/eventtypes/management/values`, version = `2015-04-01&$filter=${filter}`;
  const events = (await env.ok('GET', log, version)).json.value.filter(event => event.eventName.value === 'EndRequest');
  assert.deepEqual(events.map(event => [event.operationName.value, event.status.value]),
    [['Microsoft.Authorization/roleAssignments/write', 'Failed'], ['Microsoft.Storage/storageAccounts/write', events[1].status.value]]);
  assert.notEqual(events[1].status.value, 'Failed');
  assert.equal((await env.as(bearer, 'GET', log, version)).status, 403);
});

test('the administrator can have an application ID in capitals', async t => {
  const id = randomUUID().replace(/^./, 'a').toUpperCase(), env = await start(t, { GLOBALSTACK_AZURE_CLIENT_ID: id });
  const signed = await env.token({ id, secret: administrator.secret });
  assert.equal((await env.as(signed, 'GET', group, '2022-09-01')).status, 200);
});

test('nothing public makes a caller the administrator', async t => {
  const env = await start(t, { GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' });
  const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ oid: '22222222-2222-2222-2222-222222222222', tid: tenant, aud: arm })).toString('base64url')}.`;
  for (const bearer of ['globalstack-local-token', unsigned]) {
    for (const path of [group, '/_globalstack/state', '/_globalstack/check', '/_globalstack/calls']) assert.equal((await env.as(bearer, 'GET', path)).status, 401, path);
    for (const [listener, path] of [['portal', '/api/state'], ['appConfiguration', '/kv?api-version=1.0'], ['iotHub', '/devices?api-version=2021-04-12']]) {
      assert.equal((await send(env.ports[listener], 'GET', path, { headers: { authorization: `Bearer ${bearer}` } })).status, 403, listener);
      assert.notEqual((await send(env.ports[listener], 'GET', path, { headers: { authorization: `bearer  ${settings.GLOBALSTACK_AZURE_ACCESS_TOKEN}` } })).status, 403, listener);
    }
  }
  const documented = { grant_type: 'client_credentials', client_id: administrator.id, client_secret: 'globalstack' };
  assert.equal((await env.form('arm', `/${tenant}/oauth2/v2.0/token`, documented)).status, 401);
  assert.equal((await env.signIn(documented)).status, 401);
  // The management listener, where login.microsoftonline.com leads, signs in other clients too, with their own identity.
  const limited = await env.identity();
  const signedIn = await env.form('arm', `/${tenant}/oauth2/v2.0/token`, { ...documented, client_id: limited.id, client_secret: limited.secret, scope: `${arm}/.default` });
  assert.equal(signedIn.status, 200, signedIn.text);
  for (const path of [group, '/_globalstack/check', '/_globalstack/calls']) assert.equal((await env.as(signedIn.json.access_token, 'GET', path)).status, 403, path);
  for (const resource of [`${arm}/`, 'https://management.core.windows.net/']) {
    const first = await env.form('arm', '/common/oauth2/token', { ...documented, client_id: limited.id, client_secret: limited.secret, resource });
    assert.equal(first.status, 200, first.text);
    assert.equal((await env.as(first.json.access_token, 'GET', group)).status, 403, resource);
  }
  for (const resource of ['https://api.applicationinsights.io', 'https://api.loganalytics.io', databricksResourceAppId]) await env.token(limited, `${resource}/.default`);
  // Every way to sign in as the administrator gives its rights: as a header, by the name of the tenant, and on the port of the authority.
  const basic = { authorization: `Basic ${Buffer.from(`${administrator.id}:${administrator.secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' };
  const management = { grant_type: 'client_credentials', scope: `${arm}/.default` }, secretForm = { ...management, client_id: administrator.id, client_secret: administrator.secret };
  for (const answer of [await send(env.ports.arm, 'POST', `/${tenant}/oauth2/v2.0/token`, { headers: basic, body: new URLSearchParams(management).toString() }),
    await env.form('arm', '/globalstack.onmicrosoft.com/oauth2/v2.0/token', secretForm), await env.signIn({ client_id: administrator.id, client_secret: administrator.secret })]) {
    assert.equal(answer.status, 200, answer.text);
    assert.equal((await env.as(answer.json.access_token, 'GET', group, '2022-09-01')).status, 200);
  }
  const capitals = await env.signIn({ client_id: administrator.id, client_secret: administrator.secret, scope: `${arm.replace('management', 'MANAGEMENT')}/.default` });
  assert.equal((await env.as(` ${capitals.json.access_token}`, 'GET', group, '2022-09-01')).status, 200);
  const forGraph = await env.form('arm', `/${tenant}/oauth2/v2.0/token`, { ...documented, client_secret: administrator.secret, scope: 'https://graph.microsoft.com/.default' });
  assert.equal((await env.graph(forGraph.json.access_token, 'GET', 'applications')).status, 200);
  const own = await env.form('arm', `/${tenant}/oauth2/v2.0/token`, { ...documented, client_secret: administrator.secret });
  assert.equal((await env.as(own.json.access_token, 'GET', group)).status, 200);
  for (const path of ['/_globalstack/state', '/_globalstack/check']) assert.equal((await env.as(own.json.access_token, 'GET', path)).status, 200, path);
  assert.equal((await send(env.ports.arm, 'GET', '/_globalstack/calls', { headers: { authorization: `Bearer ${own.json.access_token}` } })).status, 200);

  for (const path of [`/${tenant}/oauth2/v2.0/authorize`, '/globalstack/devicelogin']) assert.equal((await send(env.ports.entra, 'GET', path)).status, 501, path);
  assert.equal((await env.form('entra', `/${tenant}/oauth2/v2.0/devicecode`, { client_id: administrator.id, scope: `${arm}/.default` })).status, 501);

  // A user gets any Graph permission it asks for, so its token must not change the directory.
  const agent = await env.identity(), directory = await env.token(administrator, 'https://graph.microsoft.com/.default');
  const password = `${randomBytes(12).toString('hex')}Aa1!`, userPrincipalName = 'agent@globalstack.onmicrosoft.com';
  assert.equal((await env.graph(directory, 'POST', 'users', { accountEnabled: true, displayName: 'Agent', mailNickname: 'agent', userPrincipalName, passwordProfile: { password } })).status, 201);
  const user = await env.signIn({ grant_type: 'password', client_id: agent.id, client_secret: agent.secret, username: userPrincipalName, password }, 'https://graph.microsoft.com/Directory.AccessAsUser.All');
  assert.equal(user.status, 200, user.text);
  assert.equal((await env.graph(user.json.access_token, 'POST', `applications(appId='${administrator.id}')/addPassword`, {})).status, 403);
  assert.equal((await env.graph(await env.token(agent, 'https://graph.microsoft.com/.default'), 'POST', `applications(appId='${administrator.id}')/addPassword`, {})).status, 403);

  // Keys cannot be computed from a resource ID.
  await env.ok('PUT', account, '2023-05-01', accountBody);
  const keys = (await env.arm('POST', `${account}/listKeys`, '2023-05-01')).json.keys;
  assert.notEqual(keys[0].value, createHash('sha256').update(`globalstack:storage:key1:${account.toLowerCase()}`).digest('base64'));
});

test('a writer cannot take the roles of another identity', async t => {
  const env = await start(t);
  const agent = await env.identity(), bearer = await env.token(agent);
  const network = provider('Microsoft.Network/virtualNetworks/net'), nic = provider('Microsoft.Network/networkInterfaces/nic');
  await env.ok('PUT', network, '2023-09-01', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'default', properties: { addressPrefix: '10.0.0.0/24' } }] } });
  await env.ok('PUT', nic, '2023-09-01', { location: 'eastus', properties: { ipConfigurations: [{ name: 'ip', properties: { subnet: { id: `${network}/subnets/default` } } }] } });
  const other = `${group}-other`, privileged = `${other}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/privileged`;
  await env.ok('PUT', other, '2022-09-01', { location: 'eastus' });
  const target = (await env.ok('PUT', privileged, '2023-01-31', { location: 'eastus' })).json.properties.principalId;
  await env.grant(target, roles.owner);
  await env.grant(agent.principal, roles.contributor);

  const machine = identity => ({ location: 'eastus', identity, properties: { hardwareProfile: { vmSize: 'Standard_B1s' }, networkProfile: { networkInterfaces: [{ id: nic }] },
    osProfile: { computerName: 'worker', adminUsername: 'azureuser', adminPassword: `${randomBytes(8).toString('hex')}Aa1!` },
    storageProfile: { imageReference: { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts', version: 'latest' }, osDisk: { createOption: 'FromImage' } } } });
  const claimed = await env.as(bearer, 'PUT', vm, '2023-09-01', machine({ type: 'SystemAssigned', principalId: target }));
  assert.ok(claimed.status < 300, claimed.text);
  const principal = (await env.arm('GET', vm, '2023-09-01')).json.identity.principalId;
  assert.notEqual(principal, target);
  await env.as(bearer, 'PUT', `${identities}/mine`, '2023-01-31', { location: 'eastus', properties: { principalId: target } });
  assert.notEqual((await env.arm('GET', `${identities}/mine`, '2023-01-31')).json.properties.principalId, target);

  const attached = { type: 'UserAssigned', userAssignedIdentities: { [privileged]: {} } };
  const direct = await env.as(bearer, 'PUT', vm, '2023-09-01', machine(attached));
  assert.deepEqual([direct.status, direct.json.error.code], [403, 'LinkedAuthorizationFailed']);
  const deploy = (name, template) => env.as(bearer, 'PUT', provider(`Microsoft.Resources/deployments/${name}`), '2021-04-01', { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [], ...template } } });
  await deploy('attach', { resources: [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'rolechecks', ...accountBody, identity: attached }] });
  assert.equal((await env.arm('GET', account, '2023-05-01')).status, 404);

  // The metadata endpoint gives the token of a machine to its container, or on loopback to the administrator.
  const metadata = headers => send(env.ports.imds, 'GET', `/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${arm}/`, { headers: { metadata: 'true', 'x-globalstack-imds-caller': vm, ...headers } });
  assert.equal((await metadata()).status, 404);
  assert.equal((await metadata({ authorization: `Bearer ${bearer}` })).status, 404);
  const managed = (await metadata({ authorization: `Bearer ${settings.GLOBALSTACK_AZURE_ACCESS_TOKEN}` })).json.access_token;
  assert.equal((await env.as(managed, 'GET', group, '2022-09-01')).status, 403);
  await env.grant(principal, roles.reader);
  assert.equal((await env.as(managed, 'GET', group, '2022-09-01')).status, 200);
});

test('a managed identity reads blobs, secrets, an index and a workspace with a role for them, and not without', async t => {
  const env = await start(t);
  const network = provider('Microsoft.Network/virtualNetworks/net'), nic = provider('Microsoft.Network/networkInterfaces/nic');
  await env.ok('PUT', network, '2023-09-01', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'default', properties: { addressPrefix: '10.0.0.0/24' } }] } });
  await env.ok('PUT', nic, '2023-09-01', { location: 'eastus', properties: { ipConfigurations: [{ name: 'ip', properties: { subnet: { id: `${network}/subnets/default` } } }] } });
  await env.ok('PUT', vm, '2023-09-01', { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { hardwareProfile: { vmSize: 'Standard_B1s' }, networkProfile: { networkInterfaces: [{ id: nic }] },
    osProfile: { computerName: 'worker', adminUsername: 'azureuser', adminPassword: `${randomBytes(8).toString('hex')}Aa1!` },
    storageProfile: { imageReference: { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts', version: 'latest' }, osDisk: { createOption: 'FromImage' } } } });
  const { principalId } = (await env.arm('GET', vm, '2023-09-01')).json.identity;
  const vault = provider('Microsoft.KeyVault/vaults/rolevault'), search = provider('Microsoft.Search/searchServices/rolesearch');
  await createReadyAccount(env, '2023-05-01');
  await env.ok('PUT', `${account}/blobServices/default/containers/data`, '2023-05-01', {});
  await env.ok('PUT', vault, '2023-07-01', { location: 'eastus', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true } });
  await env.ok('PUT', search, '2023-11-01', { location: 'eastus', sku: { name: 'basic' }, properties: { authOptions: { aadOrApiKey: { aadAuthFailureMode: 'http403' } } } });
  const token = async resource => (await send(env.ports.imds, 'GET', `/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${encodeURIComponent(resource)}`,
    { headers: { metadata: 'true', 'x-globalstack-imds-caller': vm, authorization: `Bearer ${settings.GLOBALSTACK_AZURE_ACCESS_TOKEN}` } })).json.access_token;
  const databricks = provider('Microsoft.Databricks/workspaces/rolebricks');
  await env.ok('PUT', databricks, '2023-02-01', { location: 'eastus', sku: { name: 'premium' }, properties: { managedResourceGroupId: `${group}-databricks` } });
  const { workspaceUrl } = (await env.arm('GET', databricks, '2023-02-01')).json.properties;
  const planes = [
    ['blob', 'https://storage.azure.com/', '/data?restype=container&comp=list', { host: 'rolechecks.blob.core.windows.net' }, '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'],
    ['keyVault', 'https://vault.azure.net', '/secrets?api-version=7.4', { host: 'rolevault.vault.azure.net' }, '4633458b-17de-408a-b874-0445c86b69e6'],
    ['search', 'https://search.azure.com', "/indexes('none')/docs/count?api-version=2024-07-01", { host: 'rolesearch.search.windows.net' }, '1407120a-92aa-4202-b7e9-c0e197c71c8f'],
    ['databricks', databricksResourceAppId, '/api/2.0/clusters/list', { host: workspaceUrl }, roles.contributor],
  ];
  await env.grant(principalId, roles.reader);
  for (const [listener, resource, path, headers, dataReader] of planes) {
    const bearer = await token(resource);
    const read = () => send(env.ports[listener], 'GET', path, { headers: { 'x-ms-version': '2023-11-03', authorization: `Bearer ${bearer}`, ...headers } });
    const refused = await read();
    assert.equal(refused.status, 403, `${listener}: ${refused.text}`);
    if (listener === 'blob') assert.match(refused.text, /<Code>AuthorizationPermissionMismatch</);
    await env.grant(principalId, dataReader);
    const answer = await read();
    // There is no index, which only a caller with the role is told.
    assert.equal(answer.status, listener === 'search' ? 404 : 200, `${listener}: ${answer.text}`);
  }
});

test('a template reads only what its caller may read', async t => {
  const env = await start(t);
  const agent = await env.identity(), bearer = await env.token(agent), other = `${group}-other`;
  const hidden = `${other}/providers/Microsoft.Storage/storageAccounts/hiddendata`, vault = `${other}/providers/Microsoft.KeyVault/vaults/hiddenvault`;
  await env.ok('PUT', other, '2022-09-01', { location: 'eastus' });
  await env.ok('PUT', hidden, '2023-05-01', accountBody);
  await env.ok('PUT', vault, '2023-07-01', { location: 'eastus', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, enabledForTemplateDeployment: true, enableRbacAuthorization: true } });
  const secret = randomBytes(12).toString('hex');
  await env.ok('PUT', `${vault}/secrets/owner`, '2023-07-01', { properties: { value: secret } });
  await env.ok('PUT', account, '2023-05-01', accountBody);
  await env.grant(agent.principal, roles.contributor);
  const deploy = (name, template, parameters) => env.as(bearer, name.endsWith('/validate') ? 'POST' : 'PUT', provider(`Microsoft.Resources/deployments/${name}`), '2021-04-01', { properties: { mode: 'Incremental', parameters, template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [], ...template } } });
  const output = value => ({ outputs: { value: { type: 'object', value } } });
  const own = await deploy('own', output(`[listKeys('${account}', '2023-05-01')]`));
  assert.ok(own.json.properties?.outputs?.value.value.keys.length, own.text);
  for (const [name, value] of [['keys', `[listKeys('${hidden}', '2023-05-01')]`], ['read', `[reference('${hidden}', '2023-05-01')]`]]) {
    const answer = await deploy(name, output(value));
    const record = await env.arm('GET', provider(`Microsoft.Resources/deployments/${name}`), '2021-04-01');
    assert.equal(record.json.properties?.outputs, undefined, name);
    assert.doesNotMatch(answer.text, /primaryEndpoints|"keyName"/);
  }
  for (const name of ['vault', 'vault/validate']) {
    const answer = await deploy(name, { parameters: { hidden: { type: 'securestring' } }, outputs: { value: { type: 'string', value: "[parameters('hidden')]" } } },
      { hidden: { reference: { keyVault: { id: vault }, secretName: 'owner' } } });
    assert.deepEqual([answer.status, answer.json.error?.code], [403, 'AuthorizationFailed'], answer.text);
    assert.doesNotMatch(answer.text, new RegExp(secret));
  }
});

test('a policy deploys with the roles of the identity of its assignment', async t => {
  const env = await start(t);
  const identity = `${identities}/remediation`, policy = 'Microsoft.Authorization/policyDefinitions/follow';
  const principal = (await env.ok('PUT', identity, '2023-01-31', { location: 'eastus' })).json.properties.principalId;
  const definition = `/subscriptions/${subscriptionId}/providers/${policy}`, assignment = provider('Microsoft.Authorization/policyAssignments/follow');
  await env.ok('PUT', definition, '2023-04-01', { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'Microsoft.ManagedIdentity/userAssignedIdentities' },
    then: { effect: 'deployIfNotExists', details: { type: 'Microsoft.Storage/storageAccounts', name: 'rolechecks', roleDefinitionIds: [role(roles.contributor)], deployment: { properties: { mode: 'incremental', template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
      resources: [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'rolechecks', ...accountBody }] } } } } } } } });
  const assign = body => env.ok('PUT', assignment, '2023-04-01', { location: 'eastus', identity: body, properties: { policyDefinitionId: definition } });
  const deployed = async name => {
    await env.ok('PUT', `${identities}/${name}`, '2023-01-31', { location: 'eastus' });
    return (await env.arm('GET', account, '2023-05-01')).status;
  };
  const attached = { type: 'UserAssigned', userAssignedIdentities: { [identity]: {} } };
  assert.equal(Object.values((await assign(attached)).json.identity.userAssignedIdentities)[0].principalId, principal);
  assert.equal(await deployed('refused'), 404);
  await env.grant(principal, roles.contributor);
  assert.equal(await deployed('user'), 200);
  await env.ok('DELETE', account, '2023-05-01');
  const system = (await assign({ type: 'SystemAssigned' })).json.identity.principalId;
  assert.equal(await deployed('unassigned'), 404);
  await env.grant(system, roles.contributor);
  assert.equal(await deployed('system'), 200);

  // Someone who may write assignments but not use the identity cannot attach it, directly or in a template.
  const agent = await env.identity(), bearer = await env.token(agent), path = provider('Microsoft.Authorization/policyAssignments/taken');
  const foreign = `${group}-other/providers/Microsoft.ManagedIdentity/userAssignedIdentities/foreign`;
  await env.ok('PUT', `${group}-other`, '2022-09-01', { location: 'eastus' });
  await env.ok('PUT', foreign, '2023-01-31', { location: 'eastus' });
  await env.grant(agent.principal, roles.uaa);
  await env.grant(agent.principal, roles.contributor);
  const body = { location: 'eastus', identity: { type: 'UserAssigned', userAssignedIdentities: { [foreign]: {} } }, properties: { policyDefinitionId: definition } };
  assert.equal((await env.as(bearer, 'PUT', path, '2023-04-01', body)).json.error.code, 'LinkedAuthorizationFailed');
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Authorization/policyAssignments', apiVersion: '2023-04-01', name: 'taken', ...body }] };
  assert.match((await env.as(bearer, 'PUT', provider('Microsoft.Resources/deployments/taken'), '2021-04-01', { properties: { mode: 'Incremental', template } })).text
    + (await env.arm('GET', provider('Microsoft.Resources/deployments/taken'), '2021-04-01')).text, /LinkedAuthorizationFailed/);
  assert.equal((await env.arm('GET', path, '2023-04-01')).status, 404);
});

test('without a token of its own the administrator gets a random one', () => {
  const module = new URL('../../azure-control-plane/src/server-support.mjs', import.meta.url).href;
  const token = () => spawnSync(process.execPath, ['--input-type=module', '-e', `import { localIdentity, roleChecks } from '${module}'; roleChecks(); const first = localIdentity.accessToken; roleChecks(); console.log(first === localIdentity.accessToken && first);`],
    { env: { PATH: process.env.PATH, GLOBALSTACK_ROLE_CHECKS: 'true', GLOBALSTACK_AZURE_CLIENT_SECRET: administrator.secret }, encoding: 'utf8' }).stdout.trim();
  const first = token(), second = token();
  assert.match(first, /^[\w-]+\.[\w-]+\.[\w-]{43}$/);
  assert.notEqual(first, second);
});

test('without the setting the local token stays the administrator', async t => {
  const env = await emulator(t);
  assert.equal((await env.arm('GET', group, '2022-09-01')).status, 200);
  await env.ok('PUT', account, '2023-05-01', accountBody);
  assert.equal((await env.arm('POST', `${account}/listKeys`, '2023-05-01')).json.keys[0].value, createHash('sha256').update(`globalstack:storage:key1:${account.toLowerCase()}`).digest('base64'));
  assert.equal((await send(env.ports.portal, 'GET', '/')).status, 200);
});

test('the full address of a webhook needs its own action, which a reader does not have', async t => {
  const env = await start(t), agent = await env.identity(), bearer = await env.token(agent);
  const subscription = `/subscriptions/${subscriptionId}`;
  const topic = provider('Microsoft.EventGrid/topics/addresses'), systemTopic = provider('Microsoft.EventGrid/systemTopics/addresses');
  const key = randomBytes(24).toString('hex'), endpointUrl = `https://hooks.example.com/api?code=${key}`, version = '2022-06-15';
  const header = randomBytes(24).toString('hex');
  await env.ok('PUT', topic, version, { location: 'eastus', properties: {} });
  await createReadyAccount(env, '2023-01-01');
  await env.ok('PUT', account + '/queueServices/default/queues/events', '2023-01-01', {});
  await env.ok('PUT', systemTopic, version, { location: 'eastus', identity: { type: 'SystemAssigned' },
    properties: { source: account, topicType: 'Microsoft.Storage.StorageAccounts' } });
  const principal = (await env.arm('GET', systemTopic, version)).json.identity.principalId;
  await env.grant(principal, 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a', account);
  const system = systemTopic + '/eventSubscriptions/queue';
  await env.ok('PUT', system, version, { properties: { deliveryWithResourceIdentity: { identity: { type: 'SystemAssigned' },
    destination: { endpointType: 'StorageQueue', properties: { resourceId: account, queueName: 'events' } } } } });
  const otherScope = provider('Microsoft.EventGrid/topics/other-addresses');
  await env.ok('PUT', otherScope, version, { location: 'eastus', properties: {} });
  const scopes = [topic, group, account, subscription];
  const hooks = [];
  for (const scope of scopes) {
    const hook = scope + '/providers/Microsoft.EventGrid/eventSubscriptions/hook';
    const created = await env.arm('PUT', hook, version, { properties: { destination: { endpointType: 'WebHook', properties: {
      endpointUrl, deliveryAttributeMappings: [{ name: 'secret', type: 'Static', properties: { value: header, isSecret: true } }],
    } } } });
    assert.equal(created.status, 201);
    hooks.push(hook);
  }
  const action = (id, apiVersion = version) => env.as(bearer, 'POST', id + '/getFullUrl', apiVersion);
  const wrongScope = (await env.grant(agent.principal, roles.contributor, otherScope)).json.id;
  for (const id of [...hooks, system]) assert.equal((await action(id)).status, 403);
  await env.ok('DELETE', wrongScope, '2022-04-01');
  const reader = (await env.grant(agent.principal, roles.reader, subscription)).json.id;
  for (const id of [...hooks, system]) {
    assert.equal((await env.as(bearer, 'GET', id, version)).status, 200);
    const refused = await action(id);
    assert.equal(refused.status, 403);
    const operation = id === system ? 'systemTopics/eventSubscriptions' : 'eventSubscriptions';
    assert.ok(refused.json.error.message.includes(`'Microsoft.EventGrid/${operation}/getFullUrl/action'`));
    assert.ok(!refused.text.includes(key) && !refused.text.includes(header), 'The denial contains a credential.');
  }
  await env.ok('DELETE', reader, '2022-04-01');
  await env.grant(agent.principal, roles.contributor, subscription);
  for (const id of hooks) {
    const answer = await action(id);
    assert.equal(answer.status, 200);
    compareFullAddress(answer.json, endpointUrl);
    assert.equal((await action(id, 'invalid-version')).status, 400);
    const lock = id + '/providers/Microsoft.Authorization/locks/held';
    await env.ok('PUT', lock, '2016-09-01', { properties: { level: 'ReadOnly' } });
    const locked = await action(id);
    assert.equal(locked.status, 409);
    assert.ok(!locked.text.includes(key) && !locked.text.includes(header), 'The lock refusal contains a credential.');
    await env.ok('DELETE', lock, '2016-09-01');
    assert.equal((await action(id.replace(/hook$/, 'missing'))).status, 404);
  }
  const unsupported = await action(system);
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.error.code, 'InvalidRequest');
  const filter = encodeURIComponent(`eventTimestamp ge '${new Date(Date.now() - 300_000).toISOString()}'`);
  const log = await send(env.ports.arm, 'GET', `${subscription}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=${filter}`,
    { headers: { authorization: `Bearer ${await env.token(administrator)}` } });
  assert.ok(log.text.includes('getFullUrl') && !log.text.includes(key) && !log.text.includes(header), 'The activity log lacks the action or contains a credential.');
});


test('full address comparisons reject extra fields without displaying values', () => {
  const marker = 'synthetic-credential-marker';
  assert.throws(() => compareFullAddress({ endpointUrl: marker, extra: marker }, marker), error => {
    assert.equal(error.message, 'The Event Grid full address response differs.');
    assert.ok(!String(error.stack).includes(marker), 'The comparison printed a credential.');
    return true;
  });
});
