import { createReplayTransport } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, request } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { storageTokenAuthorizer, blobDataRoles, queueDataContributor, tableDataContributor } from '../../azure-data-plane/src/storage-token-auth.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { createEntraAuthority } from '../../azure-data-plane/src/entra-authority.mjs';
import { storageExchange } from './support/storage-http.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';


const sub = '00000000-0000-0000-0000-000000000000', tenant = '11111111-1111-4111-8111-111111111111';
const principal = '22222222-2222-4222-8222-222222222222';
const group = `/subscriptions/${sub}/resourceGroups/token-tests`;
const accountId = name => `${group}/providers/Microsoft.Storage/storageAccounts/${name}`;
const issuer = 'https://identity.globalstack.test/tenant';
const pair = await generateKeyPair('RS256', { extractable: true });
const publicKey = { ...await exportJWK(pair.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const trust = { issuer, tenantId: tenant, subscriptionIds: [sub], jwks: { keys: [publicKey] } };
async function token(claims = {}, header = {}, key = pair.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, tid: tenant, oid: principal, aud: 'https://storage.azure.com/',
    iat: now, nbf: now - 1, exp: now + 300, ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...header }).sign(key);
}

test('assigning Storage Blob Metadata Reader grants no blob read access', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(sub, 'token-tests', { location: 'westus2' });
  const request = createReplayTransport({ store });
  const path = `${group}/providers/Microsoft.Authorization/roleAssignments/12345678-1234-4234-8234-123456789012?api-version=2022-04-01`;
  const roleDefinitionId = `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/00a52efa-d2d5-4132-af96-c9dc04ee336d`;
  const result = await request('PUT', path, { properties: { principalId: principal, principalType: 'ServicePrincipal', roleDefinitionId } });
  assert.equal(result.status, 201);
  assert.equal(result.body.properties.roleDefinitionId, roleDefinitionId);
  const authorize = storageTokenAuthorizer({ store, trusts: [trust] });
  const read = await authorize({ req: { method: 'GET', headers: { authorization: `Bearer ${await token()}` } },
    url: new URL('https://tokenaccount.blob.core.windows.net/landing/item'), account: { resourceId: accountId('tokenaccount') }, containerName: 'landing' });
  assert.equal(read.status, 403);
});

async function fixture(t) {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store, storageTokenTrusts: [trust] });
  t.after(() => runtime.dispose());
  async function listen(server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
  }
  const endpoints = {};
  for (const service of ['blob', 'queue', 'table']) endpoints[service] = await listen(createServer(runtime.storageRouter[`${service}Handler`]()));
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource }));
  async function management(method, path, body) {
    const res = await fetch(arm + path, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  await management('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' });
  for (const name of ['tokenaccount', 'otheraccount']) {
    assert.ok([200, 201, 202].includes((await management('PUT', `${accountId(name)}?api-version=2023-05-01`, {
      location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {},
    })).status));
    for (let i = 0; i < 6; i++) await management('GET', `${accountId(name)}?api-version=2023-05-01`);
    for (const container of ['landing', 'quarantine']) {
      assert.equal((await management('PUT', `${accountId(name)}/blobServices/default/containers/${container}?api-version=2023-05-01`, { properties: {} })).status, 201);
    }
  }
  async function role(name, scope, type = blobDataRoles.contributor, extra = {}) {
    const id = `${scope}/providers/Microsoft.Authorization/roleAssignments/${name}`;
    const result = await management('PUT', `${id}?api-version=2022-04-01`, { properties: {
      principalId: principal, roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${type}`, ...extra,
    } });
    assert.ok([200, 201].includes(result.status), JSON.stringify(result));
    return id;
  }
  async function send(method, path, credential, body = '', account = 'tokenaccount', service = 'blob') {
    return new Promise((resolve, reject) => {
      const req = request(endpoints[service] + path, { method, headers: { host: `${account}.${service}.core.windows.net`,
        accept: 'application/json;odata=nometadata', 'content-type': service === 'table' ? 'application/json' : 'application/xml', authorization: `Bearer ${credential}`, 'x-ms-version': '2023-11-03', 'x-ms-blob-type': 'BlockBlob', 'content-length': Buffer.byteLength(body) } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, code: res.headers['x-ms-error-code'], body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject); req.end(body);
    });
  }
  return { runtime, store, role, management, send, endpoints };
}

test('operator trusts reject unsafe keys and malformed configuration', async () => {
  const privateKey = { ...await exportJWK(pair.privateKey), kid: 'private', alg: 'RS256', use: 'sig' };
  for (const override of [{ issuer: 'http://identity.test' }, { issuer: 'https://user:password@identity.test' }, { tenantId: 'any' },
    { subscriptionIds: [] }, { jwks: { keys: [privateKey] } }, { jwks: { keys: [publicKey, publicKey] } },
    { jwks: { keys: [{ ...publicKey, alg: 'HS256' }] } }, { jwks: { keys: [{ ...publicKey, n: 'small' }] } }]) {
    assert.throws(() => storageTokenAuthorizer({ trusts: [{ ...trust, ...override }] }));
  }
  assert.throws(() => storageTokenAuthorizer({ trusts: {} }));
});

test('local storage login uses the same trust and account reader grant for blob and service reads', async t => {
  const appId = crypto.randomUUID(), clientSecret = crypto.randomUUID();
  const local = await createEntraAuthority({ tenantId: tenant, subscriptionIds: [sub], clients: [{ appId, clientSecret, objectId: principal }] });
  t.after(() => local.dispose());
  const form = new URLSearchParams({ client_id: appId, client_secret: clientSecret, grant_type: 'client_credentials', scope: 'https://storage.azure.com/.default' });
  let signed;
  const request = { method: 'POST', url: `/${tenant}/oauth2/v2.0/token`, headers: { 'content-type': 'application/x-www-form-urlencoded' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(form.toString()); } };
  await local.handler()(request, {
    writeHead(status) { assert.equal(status, 200); },
    end(body) { signed = JSON.parse(body).access_token; },
  });

  const store = new ResourceStore(), router = createStorageDataPlaneRouter({ store, tokenTrusts: [local.trust] });
  const accountName = 'tokenaccount', scope = accountId(accountName);
  router.registerStorageAccount({ accountName, resourceId: scope });
  router.registerContainer({ accountName, containerName: 'landing' });
  const send = async (method, url, credential) => {
    const headers = { host: `${accountName}.blob.core.windows.net`, authorization: `Bearer ${credential}` };
    let status;
    await router.blobHandler()({ method, url, headers }, { writeHead(code) { status = code; }, end() {} });
    return status;
  };
  const properties = '/?restype=service&comp=properties';
  assert.equal(await send('GET', properties, signed), 403);
  store.resources.set('reader', { type: 'Microsoft.Authorization/roleAssignments', properties: { scope, principalId: principal,
    roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${blobDataRoles.reader}` } });
  const foreign = await token();
  for (const path of [properties, '/landing?restype=container&comp=list']) {
    assert.equal(await send('GET', path, signed), 200);
    assert.equal(await send('GET', path, foreign), 401);
  }
  assert.equal(await send('PUT', properties, signed), 403);
});

test('Blob bearer access follows live ARM container roles and revocation', async t => {
  const f = await fixture(t), signed = await token(), scope = `${accountId('tokenaccount')}/blobServices/default/containers/landing`;
  assert.equal((await f.send('PUT', '/landing/file.txt', signed, 'protected bytes')).status, 403);
  const role = await f.role('33333333-3333-4333-8333-333333333333', scope);
  assert.equal((await f.send('PUT', '/landing/file.txt', signed, 'protected bytes')).status, 201);
  assert.equal((await f.send('GET', '/landing/file.txt', signed)).body, 'protected bytes');
  assert.equal((await f.send('HEAD', '/landing/file.txt', signed)).status, 200);
  assert.equal((await f.send('GET', '/landing?restype=container&comp=list', signed)).status, 200);
  for (const [path, account] of [['/quarantine/file.txt', 'tokenaccount'], ['/landing/file.txt', 'otheraccount']]) {
    assert.equal((await f.send('PUT', path, signed, 'forbidden', account)).status, 403);
  }
  await f.management('DELETE', `${role}?api-version=2022-04-01`);
  assert.equal((await f.send('DELETE', '/landing/file.txt', signed)).status, 403);
  assert.equal((await f.send('GET', '/landing/file.txt', signed)).status, 403);
  await f.role('44444444-4444-4444-8444-444444444444', scope, blobDataRoles.reader);
  assert.equal((await f.send('GET', '/landing/file.txt', signed)).body, 'protected bytes');
  for (const method of ['PUT', 'DELETE']) assert.equal((await f.send(method, '/landing/file.txt', signed)).status, 403);
  assert.equal((await f.send('PUT', '/landing/file.txt?comp=block', signed)).status, 403);
  assert.equal((await f.send('PUT', '/landing/file.txt?comp=snapshot', signed)).status, 501);
});

test('invalid signatures, claims and untrusted tokens cannot read or mutate blobs', async t => {
  const f = await fixture(t);
  await f.role('33333333-3333-4333-8333-333333333333', accountId('tokenaccount'));
  const valid = await token();
  assert.equal((await f.send('PUT', '/landing/file.txt', valid, 'unchanged')).status, 201);
  const otherPair = await generateKeyPair('RS256');
  const now = Math.floor(Date.now() / 1000);
  const credentials = ['globalstack-local-token', valid.slice(0, -12) + 'AAAAAAAAAAAA',
    await token({}, {}, otherPair.privateKey), await token({}, { kid: 'unknown' }),
    await token({}, { jku: 'https://attacker.invalid/keys' }), await token({ tid: sub }),
    await token({ iss: 'https://untrusted.invalid' }), await token({ aud: 'https://vault.azure.net' }),
    await token({ exp: now - 1 }), await token({ nbf: now + 60 }), await token({ iat: now + 60 }),
    await token({ oid: 'not-a-principal' }), await token({ exp: undefined }), await token({ tid: undefined })];
  for (const credential of credentials) {
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await f.send(method, '/landing/file.txt', credential, method === 'PUT' ? 'forbidden' : '')).status, 401);
  }
  assert.equal((await f.send('GET', '/landing/file.txt', await token({ oid: sub }))).status, 403);
  assert.equal((await f.send('GET', '/landing/file.txt', valid)).body, 'unchanged');
});

test('conditional assignments fail closed and account roles permit sibling containers', async t => {
  const f = await fixture(t), signed = await token();
  const role = await f.role('33333333-3333-4333-8333-333333333333', accountId('tokenaccount'), blobDataRoles.owner,
    { condition: 'unsupported condition', conditionVersion: '2.0' });
  assert.equal((await f.send('PUT', '/landing/file.txt', signed, 'denied')).status, 403);
  await f.management('DELETE', `${role}?api-version=2022-04-01`);
  await f.role('44444444-4444-4444-8444-444444444444', accountId('tokenaccount'), blobDataRoles.contributor);
  for (const container of ['landing', 'quarantine']) {
    assert.equal((await f.send('PUT', `/${container}/file.txt`, signed, container)).status, 201);
    assert.equal((await f.send('DELETE', `/${container}/file.txt`, signed)).status, 202);
  }
});

for (const [service, dataRole, path, body] of [
  ['queue', queueDataContributor, '/work-items', ''],
  ['table', tableDataContributor, '/Tables', JSON.stringify({ TableName: 'WorkItems' })],
]) test(`${service} bearer operations enforce service roles, account isolation and revocation`, async t => {
  const f = await fixture(t), signed = await token();
  const method = service === 'queue' ? 'PUT' : 'POST';
  const send = (verb, route, credential = signed, payload = '', account = 'tokenaccount') => f.send(verb, route, credential, payload, account, service);
  await f.role('33333333-3333-4333-8333-333333333333', accountId('tokenaccount'), blobDataRoles.owner);
  assert.equal((await send(method, path, signed, body)).status, 403);
  const role = await f.role('44444444-4444-4444-8444-444444444444', accountId('tokenaccount'), dataRole);
  assert.equal((await send(method, path, 'forged', body)).status, 401);
  assert.equal((await send(method, path, await token({ aud: 'https://vault.azure.net' }), body)).status, 401);
  assert.equal((await send(method, path, signed, body, 'otheraccount')).status, 403);
  assert.equal((await send(method, path, signed, body)).status, 201);
  const readPath = service === 'queue' ? '/work-items/messages?peekonly=true' : '/WorkItems';
  if (service === 'queue') {
    assert.equal((await send('POST', '/work-items/messages', signed, '<QueueMessage><MessageText>payload</MessageText></QueueMessage>')).status, 201);
    assert.match((await send('GET', readPath)).body, /payload/);
  } else {
    assert.equal((await send('POST', '/WorkItems', signed, JSON.stringify({ PartitionKey: 'p', RowKey: 'r', Value: 'payload' }))).status, 201);
    assert.match((await send('GET', readPath)).body, /payload/);
  }
  await f.management('DELETE', `${role}?api-version=2022-04-01`);
  assert.equal((await send('GET', readPath)).status, 403);
  await f.role('55555555-5555-4555-8555-555555555555', accountId('tokenaccount'), dataRole, { condition: 'unsupported', conditionVersion: '2.0' });
  assert.equal((await send('GET', readPath)).status, 403);
});

test('queue grants cannot reach sibling queues and table-scoped grants cannot authorize unparsed batch bodies', async t => {
  const f = await fixture(t), signed = await token();
  for (const path of ['queueServices/default/queues/work-items', 'tableServices/default/tables/WorkItems']) {
    assert.ok([200, 201].includes((await f.management('PUT', `${accountId('tokenaccount')}/${path}?api-version=2023-05-01`, { properties: {} })).status));
  }
  await f.role('33333333-3333-4333-8333-333333333333', `${accountId('tokenaccount')}/queueServices/default/queues/work-items`, queueDataContributor);
  assert.equal((await f.send('PUT', '/work-items', signed, '', 'tokenaccount', 'queue')).status, 204);
  assert.equal((await f.send('PUT', '/other-items', signed, '', 'tokenaccount', 'queue')).status, 403);
  await f.role('44444444-4444-4444-8444-444444444444', `${accountId('tokenaccount')}/tableServices/default/tables/WorkItems`, tableDataContributor);
  assert.equal((await f.send('POST', '/$batch', signed, '', 'tokenaccount', 'table')).status, 403);
});

test('ARM PATCH changes updatable storage settings, including the firewall and identity, and keeps account data', async t => {
  const f = await fixture(t), account = 'tokenaccount', signed = await token();
  const path = `${accountId(account)}?api-version=2023-05-01`;
  const key = () => f.runtime.storageRouter.account(account).accountKey;
  const blob = { surface: 'blob', method: 'PUT', path: '/landing/kept.txt', body: 'kept bytes', headers: { 'x-ms-blob-type': 'BlockBlob' } };
  const read = { surface: 'blob', method: 'GET', path: '/landing/kept.txt' };
  const exchange = (operation, name = account) => storageExchange({ account: name, key: f.runtime.storageRouter.account(name).accountKey,
    origin: f.endpoints[operation.surface], ...operation });
  // GET responses count reads in GlobalStack metadata; compare Azure fields only.
  const visible = resource => { const copy = structuredClone(resource); delete copy.globalstack; return copy; };
  assert.equal((await exchange(blob)).status, 201);
  const before = (await f.management('GET', path)).body;
  const unchangedKey = key();

  const missing = await f.management('PATCH', `${accountId('absentaccount')}?api-version=2023-05-01`, { properties: { allowSharedKeyAccess: false } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'ResourceNotFound');
  assert.equal((await f.management('GET', `${accountId('absentaccount')}?api-version=2023-05-01`)).status, 404);

  const disabled = await f.management('PATCH', path, { properties: { allowSharedKeyAccess: false } });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  const expected = visible(before);
  expected.properties.allowSharedKeyAccess = false;
  assert.deepEqual(visible(disabled.body), expected);
  assert.deepEqual(visible((await f.management('GET', path)).body), expected);
  assert.equal(key(), unchangedKey);
  const denied = await exchange(read);
  assert.equal(denied.status, 403);
  assert.match(denied.body, /KeyBasedAuthenticationNotPermitted/);
  assert.equal((await exchange(blob, 'otheraccount')).status, 201, 'other accounts keep shared-key access');
  await f.role('44444444-4444-4444-8444-444444444444', accountId(account), blobDataRoles.reader);
  const bearerRead = await f.send('GET', '/landing/kept.txt', signed);
  assert.equal(bearerRead.status, 200);
  assert.equal(bearerRead.body, 'kept bytes');

  const tagged = await f.management('PATCH', path, { tags: { owner: 'documents' } });
  assert.equal(tagged.status, 200);
  assert.deepEqual(tagged.body.tags, { owner: 'documents' });
  assert.equal(tagged.body.properties.allowSharedKeyAccess, false, 'omitted properties keep their values');
  assert.equal((await exchange(read)).status, 403);

  for (const name of ['Standard_GRS', 'Standard_RAGRS', 'Standard_LRS']) {
    const updated = await f.management('PATCH', path, { sku: { name } });
    assert.equal(updated.status, 200);
    const expected = visible(tagged.body);
    if (name !== 'Standard_LRS') Object.assign(expected.properties, { secondaryLocation: 'westcentralus', statusOfSecondary: 'available' });
    if (name === 'Standard_RAGRS') {
      expected.properties.secondaryEndpoints = Object.fromEntries(['blob', 'queue', 'table', 'web', 'dfs'].map(service =>
        [service, `https://${account}-secondary.${service}.core.windows.net/`]));
    }
    assert.deepEqual(visible(updated.body), { ...expected, sku: { name, tier: 'Standard' } });
  }
  assert.equal(key(), unchangedKey);
  assert.equal((await f.send('GET', '/landing/kept.txt', signed)).body, 'kept bytes');

  const beforeRefusal = visible((await f.management('GET', path)).body);
  for (const body of [{ location: 'eastus2' }, { sku: { name: 'Standard_ZRS' }, tags: {} }, { sku: { name: 'Premium_LRS' } }, { kind: 'BlobStorage' }]) {
    const rejected = await f.management('PATCH', path, body);
    assert.equal(rejected.status, 501, JSON.stringify(body));
    assert.equal(rejected.body.error.code, 'GlobalStackRouteNotImplemented');
  }
  for (const body of [{ properties: { allowSharedKeyAccess: 'true' } }, { properties: { networkAcls: { bogus: true } } }, { properties: { networkAcls: { resourceAccessRules: [{ resourceId: '' }] } } },
    { properties: { networkAcls: { virtualNetworkRules: [{ id: 'x', state: 42 }] } } }, { properties: { networkAcls: {} } }, { properties: { networkAcls: { defaultAction: 'Block' } } },
    { properties: { networkAcls: { defaultAction: 'Deny', ipRules: [{ value: '127.0.0.1', action: 'Deny' }] } } }, { tags: { count: 1 } }, []]) {
    const rejected = await f.management('PATCH', path, body);
    assert.equal(rejected.status, 400, JSON.stringify(body));
    assert.equal(rejected.body.error.code, 'InvalidRequestBody');
  }
  assert.deepEqual(visible((await f.management('GET', path)).body), beforeRefusal);
  assert.equal((await f.management('PATCH', `${accountId(account)}`, { tags: {} })).status, 400);

  assert.equal((await f.management('PATCH', path, { properties: { allowSharedKeyAccess: true } })).status, 200);
  // A firewall set by PATCH is enforced by the data plane: listed loopback passes, an empty rule set denies.
  const listed = await f.management('PATCH', path, { properties: { networkAcls: { defaultAction: 'Deny', bypass: 'AzureServices', ipRules: [{ value: '127.0.0.1', action: 'Allow' }] } } });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.properties.networkAcls.ipRules[0].value, '127.0.0.1');
  assert.equal((await exchange(read)).status, 200, 'a listed client address passes the firewall');
  assert.equal((await f.management('PATCH', path, { sku: { name: 'Standard_LRS', bogus: null }, tags: { bad: 'yes' } })).status, 501);
  const partial = await f.management('PATCH', path, { sku: null, properties: { networkAcls: { bypass: 'None' } } });
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.body.sku, listed.body.sku);
  assert.deepEqual(partial.body.properties.networkAcls, { ...listed.body.properties.networkAcls, bypass: 'None' });
  assert.equal((await exchange(read)).status, 200);
  assert.equal((await f.management('PATCH', path, { properties: { networkAcls: { ipRules: [] } } })).status, 200);
  const acls = async () => (await f.management('GET', path)).body.properties.networkAcls;
  const kept = await acls();
  assert.equal((await f.management('PATCH', path, { properties: { networkAcls: { ipv6Rules: [] } } })).status, 200);
  assert.deepEqual(await acls(), { ...kept, ipv6Rules: [] });
  for (const wrong of [{ resourceAccessRules: [false] }, { resourceAccessRules: 'x' }, { resourceAccessRules: { every: 1 } }, { resourceAccessRules: [{ resourceId: 'id', tenantId: 42 }] }, { ipv6Rules: [7] }]) {
    assert.ok((await f.management('PATCH', path, { properties: { networkAcls: wrong } })).status >= 400);
    assert.deepEqual(await acls(), { ...kept, ipv6Rules: [] });
  }
  assert.equal((await exchange(read)).status, 403, 'a firewall with no matching rule denies the client');
  assert.equal((await f.management('PATCH', path, { properties: { networkAcls: { defaultAction: 'Allow' } } })).status, 200);
  const identity = await f.management('PATCH', path, { identity: { type: 'SystemAssigned' } });
  assert.equal(identity.status, 200);
  assert.equal(identity.body.identity.type, 'SystemAssigned');
  const restored = await exchange(read);
  assert.equal(restored.status, 200);
  assert.equal(restored.body, 'kept bytes');
});

test('ARM shared-key setting blocks signed storage requests without disabling bearer access', async t => {
  const f = await fixture(t), account = 'tokenaccount', signed = await token();
  const operations = [
    { surface: 'blob', method: 'PUT', path: '/landing/key.txt', body: 'key bytes', headers: { 'x-ms-blob-type': 'BlockBlob' } },
    { surface: 'queue', method: 'PUT', path: '/key-items' },
    { surface: 'table', method: 'POST', path: '/Tables', body: JSON.stringify({ TableName: 'KeyItems' }), headers: { accept: 'application/json', 'content-type': 'application/json' } },
  ];
  for (const allowed of [false, true]) {
    const update = await f.management('PUT', `${accountId(account)}?api-version=2023-05-01`, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { allowSharedKeyAccess: allowed } });
    assert.ok([200, 201, 202].includes(update.status), JSON.stringify(update));
    const key = f.runtime.storageRouter.account(account).accountKey;
    for (const operation of operations) {
      const result = await storageExchange({ account, key, origin: f.endpoints[operation.surface], ...operation });
      assert.equal(result.status, allowed ? 201 : 403, JSON.stringify(result));
      if (!allowed) assert.match(result.body, /KeyBasedAuthenticationNotPermitted/);
    }
    if (!allowed) {
      await f.role('33333333-3333-4333-8333-333333333333', accountId(account), blobDataRoles.contributor);
      assert.equal((await f.send('PUT', '/landing/identity.txt', signed, 'identity bytes')).status, 201);
    }
  }
});

test('the table collection answers as Tables and Tables(), one table can be read, and blob listings accept copy and snapshot details', async t => {
  const f = await fixture(t), account = 'tokenaccount';
  const created = await f.management('PUT', `${accountId(account)}?api-version=2023-05-01`, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  assert.ok([200, 201, 202].includes(created.status), JSON.stringify(created));
  const key = f.runtime.storageRouter.account(account).accountKey;
  const json = { accept: 'application/json;odata=minimalmetadata', 'content-type': 'application/json' };
  const table = operation => storageExchange({ account, key, surface: 'table', origin: f.endpoints.table, headers: json, ...operation });
  assert.equal((await table({ method: 'POST', path: '/Tables()', body: JSON.stringify({ TableName: 'ParenItems' }) })).status, 201);
  assert.equal((await table({ method: 'POST', path: '/Tables()', body: JSON.stringify({ TableName: 'ParenItems' }) })).status, 409);
  const one = await table({ method: 'GET', path: "/Tables('ParenItems')" });
  assert.deepEqual([one.status, JSON.parse(one.body)], [200, { TableName: 'ParenItems' }]);
  const missing = await table({ method: 'GET', path: "/Tables('Absent')" });
  assert.equal(missing.status, 404);
  assert.match(missing.body, /ResourceNotFound/);
  assert.deepEqual(JSON.parse((await table({ method: 'GET', path: '/Tables()' })).body).value.map(item => item.TableName).filter(name => name === 'ParenItems'), ['ParenItems']);

  const blob = operation => storageExchange({ account, key, surface: 'blob', origin: f.endpoints.blob, ...operation });
  assert.equal((await blob({ method: 'PUT', path: '/listing?restype=container' })).status, 201);
  assert.equal((await blob({ method: 'PUT', path: '/listing/a.txt', body: 'a', headers: { 'x-ms-blob-type': 'BlockBlob' } })).status, 201);
  const listed = await blob({ method: 'GET', path: '/listing?restype=container&comp=list&prefix=&maxresults=5000&include=Copy%2CMetadata%2CSnapshots' });
  assert.equal(listed.status, 200, listed.body);
  assert.match(listed.body, /<Name>a\.txt<\/Name>/);
  assert.equal((await blob({ method: 'GET', path: '/listing?restype=container&comp=list&include=deleted' })).status, 501);
});

test('a Queue path with malformed percent-encoding returns 400 to a bearer caller', async t => {
  const router = createStorageDataPlaneRouter({ store: new ResourceStore(), tokenTrusts: [trust] });
  router.registerStorageAccount({ accountName: 'tokenaccount', accountKey: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64'), resourceId: accountId('tokenaccount') });
  const handler = router.queueHandler();
  // A rejected handler answers 500 here, so a regression fails the assertion and cannot hang the runner.
  const server = createServer((req, res) => Promise.resolve().then(() => handler(req, res)).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const authorization = `Bearer ${await token()}`;
  const response = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/%E0%A4%A/messages',
      headers: { host: 'tokenaccount.queue.core.windows.net', authorization, 'x-ms-version': '2023-11-03' } }, res => {
      res.resume(); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, code: res.headers['x-ms-error-code'] }));
    });
    req.setTimeout(2000, () => req.destroy(new Error('timed out'))); req.on('error', reject); req.end();
  });
  assert.deepEqual(response, { status: 400, code: 'InvalidUri' });
});

async function blobHarness(t, properties) {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store });
  t.after(() => runtime.dispose());
  const management = createReplayTransport({ store, onResourcePut: runtime.syncResource });
  const account = accountId('tokenaccount'), api = '?api-version=2023-05-01';
  store.putResourceGroup(sub, 'token-tests', { location: 'westus2' });
  const created = await management('PUT', account + api, { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties });
  assert.equal(created.status, 202);
  runtime.storageRouter.registerContainer({ accountName: 'tokenaccount', containerName: 'landing' });
  const [key, otherKey] = (await management('POST', `${account}/listKeys${api}`)).body.keys.map(item => item.value);
  const handle = runtime.storageRouter.blobHandler();
  async function send(method, url, body = '', { encrypted = true, remoteAddress = '127.0.0.1', headers = {} } = {}) {
    const req = Readable.from([Buffer.from(body)]);
    req.method = method;
    req.url = url;
    req.headers = { host: 'tokenaccount.blob.core.windows.net', 'x-ms-blob-type': 'BlockBlob', ...headers };
    req.socket = { encrypted, remoteAddress };
    const response = { headers: {} };
    await handle(req, {
      setHeader(name, value) { response.headers[name] = value; },
      writeHead(status, headers) { response.status = status; response.code = headers['x-ms-error-code']; Object.assign(response.headers, headers); },
      end(bytes) { response.body = bytes.toString(); },
    });
    return response;
  }
  // The documented strings to sign of version 2020-12-06 and later.
  const query = (fields, text, signingKey) => new URLSearchParams({ ...fields,
    sig: createHmac('sha256', Buffer.from(signingKey, 'base64')).update(text.join('\n')).digest('base64') }).toString();
  const pick = (fields, names) => names.split(' ').map(name => fields[name] ?? '');
  const serviceSas = (resource, fields, signingKey = key) => {
    const all = { sv: '2022-11-02', sr: 'b', sp: 'r', se: '2099-01-01T00:00:00Z', ...fields };
    return query(all, [...pick(all, 'sp st se'), `/blob/tokenaccount/${resource}`, ...pick(all, 'si sip spr sv sr'), '', '',
      ...pick(all, 'rscc rscd rsce rscl rsct')], signingKey);
  };
  const accountSas = fields => {
    const all = { sv: '2022-11-02', ss: 'b', srt: 'sco', sp: 'rl', se: '2099-01-01T00:00:00Z', ...fields };
    return query(all, ['tokenaccount', ...pick(all, 'sp ss srt st se sip spr sv'), '', ''], key);
  };
  return { store, runtime, management, send, account, api, otherKey, serviceSas, accountSas };
}

test('Blob service SAS checks the signed time window after the signature', async t => {
  const { runtime, management, send, account, api, serviceSas } = await blobHarness(t);
  for (const body of [{ toJSON: () => null }, [], { signedExpiry: 123 }, { signedStart: {} }]) {
    assert.equal((await management('POST', `${account}/ListServiceSas${api}`, body)).status, 400);
  }
  const signedPath = (st, se) => `/landing/item?${serviceSas('landing/item', { sp: 'rw', spr: 'https', ...(st && { st }), se: se ?? '' })}`;
  const start = '2025-01-01T00:00Z', expiry = '2025-01-01T00:01:00Z';
  const path = signedPath(start, expiry);
  let now = Date.parse(start);
  runtime.storageRouter.now = () => now;
  assert.equal((await send('PUT', path, 'original')).status, 201);
  for (const [seconds, status] of [[-1, 403], [0, 200], [1, 200], [59, 200], [60, 403], [61, 403]]) {
    now = Date.parse(start) + seconds * 1000;
    const response = await send('GET', path);
    assert.equal(response.status, status, String(seconds));
    if (status === 403) {
      assert.equal(response.code, 'AuthenticationFailed');
      assert.ok(response.body.includes(`Signature not valid in the specified time frame: Start [${new Date(start).toUTCString()}] - Expiry [${new Date(expiry).toUTCString()}] - Current [${new Date(now).toUTCString()}]`));
    }
  }
  const invalid = await send('GET', path.replace('/item?', '/other?'));
  assert.equal(invalid.status, 403);
  assert.match(invalid.body, /Signature did not match. String to sign used was rw/);
  assert.doesNotMatch(invalid.body, /time frame/);
  assert.equal((await send('PUT', path, 'replacement')).status, 403);
  assert.equal((await send('GET', signedPath('2025-01-01', '2025-01-02'))).status, 200);
  for (const [from, to] of [
    [null, null], ['bad', '2025-01-02'], [null, 'bad'], [null, '2025-02-30'],
    ['2025-01-01T00:01:01.0000001Z', '2025-01-02'],
  ]) {
    const denied = await send('GET', signedPath(from, to));
    assert.equal(denied.status, 403);
    assert.equal(denied.code, 'AuthenticationFailed');
  }
  const malformed = await send('GET', signedPath('a<&\uFFFF', 'bad\0'));
  assert.equal(malformed.status, 403);
  assert.equal(malformed.code, 'AuthenticationFailed');
  assert.match(malformed.body, /<AuthenticationErrorDetail>Signature fields not well formed.</);
  const echoed = await send('GET', path.replace(/st=[^&]*/, 'st=2025-01-01').replace('/item?', '/a%3C%26%EF%BF%BF?'));
  assert.match(echoed.body, /landing\/a&lt;&amp;\uFFFD/);
  const past = await send('GET', signedPath(null, '2025-01-01'));
  assert.ok(past.body.includes(`Signed expiry time [Wed, 01 Jan 2025 00:00:00 GMT] must be after signed start time [${new Date(now).toUTCString()}]`));
  const valid = await send('GET', signedPath(null, '2025-01-01T00:01:01.001Z'));
  assert.equal(valid.status, 200);
  assert.equal(valid.body, 'original');
});

test('anonymous Blob requests follow the public access of the account and the container', async t => {
  const { runtime, management, send, account, api, serviceSas } = await blobHarness(t, { allowBlobPublicAccess: true });
  for (let i = 0; i < 6; i++) await management('GET', account + api);
  for (const [name, publicAccess] of [['none', 'None'], ['blob', 'Blob'], ['cont', 'Container']]) {
    assert.equal((await management('PUT', `${account}/blobServices/default/containers/${name}${api}`, { properties: { publicAccess } })).status, 201);
    assert.equal((await send('PUT', `/${name}/f.txt?${serviceSas(name, { sr: 'c', sp: 'rcwl' })}`, 'canary')).status, 201);
  }
  const code = async (method, path) => { const { status, code } = await send(method, path); return code ? [status, code] : status; };
  const noAuth = [401, 'NoAuthenticationInformation'];
  for (const [name, blob, missing, container] of [['none', noAuth, noAuth, noAuth], ['blob', 200, [404, 'BlobNotFound'], noAuth],
    ['cont', 200, [404, 'BlobNotFound'], 200], ['missing', noAuth, noAuth, noAuth]]) {
    assert.deepEqual(await code('GET', `/${name}/f.txt`), blob, name);
    assert.deepEqual(await code('HEAD', `/${name}/f.txt`), blob, name);
    assert.deepEqual(await code('GET', `/${name}/no.txt`), missing, name);
    assert.deepEqual(await code('GET', `/${name}?restype=container`), container, name);
    assert.deepEqual(await code('GET', `/${name}?restype=container&comp=list`), container, name);
    assert.deepEqual(await code('DELETE', `/${name}/f.txt`), noAuth, name);
    assert.deepEqual(await code('DELETE', `/${name}?restype=container`), noAuth, name);
    assert.deepEqual(await code('PUT', `/${name}/x.txt`), [404, 'ResourceNotFound'], name);
  }
  assert.equal((await send('GET', '/blob/f.txt')).body, 'canary');
  assert.match((await send('GET', '/none/f.txt')).headers['www-authenticate'], /^Bearer authorization_uri=https:\/\/login\.microsoftonline\.com\/[^/]+\/oauth2\/authorize resource_id=https:\/\/storage\.azure\.com$/);
  assert.deepEqual(await code('GET', '/?comp=list'), [404, 'ResourceNotFound']);
  assert.deepEqual(await code('GET', '/blob/f.txt?sv=2022-11-02&sr=b&sp=r&se=2099-01-01'), noAuth);
  for (const name of ['ses', 'skoid', 'skother', 'sdd']) assert.deepEqual(await code('GET', `/blob/f.txt?${name}=x`), noAuth);
  assert.deepEqual(await code('GET', `/blob/f.txt?${serviceSas('blob/other', {})}`), [403, 'AuthenticationFailed']);
  assert.deepEqual(await code('GET', '/cont?restype=container&comp=list&include=versions'), [501, 'NotImplemented']);
  for (const method of ['GET', 'HEAD']) assert.equal(await code(method, '/blob/f.txt?include=versions'), 200);
  assert.deepEqual(await code('GET', '/blob/f.txt?versionid=2026-01-01T00:00:00.0000000Z'), [501, 'NotImplemented']);

  for (const [publicAccess, status] of [[['Container'], 400], [{ toString: 0 }, 400], ['CoNtAiNeR', 201]]) {
    assert.equal((await management('PUT', `${account}/blobServices/default/containers/odd${api}`, { properties: { publicAccess } })).status, status);
    assert.deepEqual(await code('GET', '/odd?restype=container&comp=list'), noAuth);
  }
  const listed = await management('GET', `${account}/blobServices/default/containers/blob${api}`);
  assert.equal(listed.body.properties.publicAccess, 'Blob');
  assert.equal((await management('PATCH', account + api, { properties: { allowBlobPublicAccess: false } })).status, 200);
  assert.deepEqual(await code('GET', '/blob/f.txt'), noAuth);
  assert.deepEqual(await code('GET', '/cont?restype=container&comp=list'), noAuth);
  assert.equal(await code('GET', `/none/f.txt?${serviceSas('none/f.txt', {})}`), 200);
  const refused = await management('PUT', `${account}/blobServices/default/containers/open${api}`, { properties: { publicAccess: 'Container' } });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'PublicAccessNotPermitted']);
  assert.match(refused.body.error.message, /^Public access is not permitted on this storage account\.\nRequestId:[0-9a-f-]{36}\nTime:\d{4}-\d\d-\d\dT[\d:.]+Z$/);

  // A container that is deleted and created again on the data plane is private.
  await management('PATCH', account + api, { properties: { allowBlobPublicAccess: true } });
  assert.equal(await code('GET', '/blob/f.txt'), 200);
  runtime.storageRouter.unregisterContainer({ accountName: 'tokenaccount', containerName: 'blob' });
  runtime.storageRouter.registerContainer({ accountName: 'tokenaccount', containerName: 'blob' });
  assert.deepEqual(await code('GET', '/blob/f.txt'), noAuth);
});

test('service and account SAS limit a Blob request to what was signed', async t => {
  const { runtime, management, send, account, api, otherKey, serviceSas, accountSas } = await blobHarness(t);
  const events = [];
  runtime.storageRouter.onBlobEvent = event => events.push(event.api);
  const container = fields => serviceSas('landing', { sr: 'c', ...fields }), blob = fields => serviceSas('landing/f.txt', fields);
  const list = '/landing?restype=container&comp=list&', file = '/landing/f.txt?';
  const check = async (method, path, expected, detail, socket) => {
    const response = await send(method, path, method === 'PUT' ? 'canary' : '', socket);
    assert.deepEqual(response.code ? [response.status, response.code] : response.status, expected, `${method} ${path.split('sig=')[0]}`);
    if (detail) assert.ok(response.body.includes(detail), response.body);
    return response;
  };
  const failed = [403, 'AuthenticationFailed'], permission = [403, 'AuthorizationPermissionMismatch'], gap = [501, 'NotImplemented'];
  await check('PUT', file + container({ sp: 'rcwl' }), 201);
  await check('GET', file + blob(), 200);
  await check('GET', file + blob({ sv: '2015-04-05' }), failed);
  await check('GET', `/landing/no.txt?${blob()}`, failed, 'Signature did not match. String to sign used was r\n');
  await check('GET', list + blob(), failed, 'The specified signed resource is not allowed for the this resource level');
  await check('GET', `/?comp=list&${container({ sp: 'rl' })}`, failed, 'resource level');
  await check('PUT', file + blob(), permission);
  await check('DELETE', file + blob(), permission);
  await check('DELETE', file + blob({ sp: 'rw' }), permission);
  await check('GET', file + blob({ sp: 'w' }), permission);
  await check('PUT', file + blob({ sp: 'c' }), gap);
  await check('PUT', `${file}comp=blocklist&${blob({ sp: 'c' })}`, gap);
  await check('PUT', `${file}comp=metadata&${blob({ sp: 'c' })}`, permission);
  await check('PUT', `/landing/new.txt?${container({ sp: 'c' })}`, 201);
  await check('PUT', `/landing/new.txt?${accountSas({ sp: 'c' })}`, gap);
  const racing = await Promise.all(['a', 'b'].map(body => send('PUT', `/landing/race.txt?${container({ sp: 'c' })}`, body, { headers: { 'if-none-match': '*' } })));
  assert.deepEqual(racing.map(response => [response.status, response.code]).sort(), [[201, undefined], [409, 'BlobAlreadyExists']]);
  await check('GET', file + container(), 200);
  await check('GET', `/landing/no.txt?${container()}`, [404, 'BlobNotFound']);
  await check('GET', list + container({ sp: 'rl' }), 200);
  await check('GET', list + container(), permission);
  await check('GET', `${file}include=versions&${container()}`, 200);
  await check('GET', `/landing?restype=container&${container()}`, gap);
  await check('DELETE', `/landing?restype=container&${container({ sp: 'rd' })}`, gap);
  await check('GET', `/other/f.txt?${container()}`, failed);
  await check('GET', file + serviceSas('landing/f.txt', {}, otherKey), failed);
  await check('GET', file + container({ sp: 'lr' }), failed, 'Signature fields not well formed.');
  await check('GET', file + blob({ se: '' }), failed, 'se is mandatory. Cannot be empty');
  await check('GET', file + blob({ si: 'nopolicy', se: '', sp: '' }), failed, 'SAS identifier cannot be found for specified signed identifier');
  await check('GET', file + blob({ sip: '203.0.113.1' }), [403, 'AuthorizationSourceIPMismatch'], 'using this source IP 127.0.0.1.');
  await check('GET', file + blob({ sip: '127.0.0.0-127.0.0.9' }), 200);
  await check('GET', file + blob({ sip: '127.0.0.1' }), 200, null, { remoteAddress: '::ffff:127.0.0.1' });
  await check('GET', file + blob({ spr: 'https' }), [403, 'AuthorizationProtocolMismatch'], 'using this protocol.', { encrypted: false });
  await check('GET', file + blob({ spr: 'https' }), 200);
  await check('GET', file + blob({ spr: 'https,http' }), 200, null, { encrypted: false });
  for (const extra of ['skoid=x', 'ses=scope', 'snapshot=x', 'sdd=1', 'versionid=2026-01-01T00:00:00.0000000Z', 'SIP=127.0.0.1', 'sp=rw']) {
    await check('GET', `${file}${blob()}&${extra}`, gap);
  }
  for (const sr of ['d', 'bs', 'bv']) await check('GET', file + blob({ sr }), gap);
  for (const include of ['versions', 'metadata,Snapshots']) await check('GET', `${list}include=${include}&${container({ sp: 'rl' })}`, gap);
  const overridden = await check('GET', file + blob({ rsct: 'text/csv', rscd: 'attachment; filename=a b.csv' }), 200);
  assert.deepEqual([overridden.headers['content-type'], overridden.headers['content-disposition']], ['text/csv', 'attachment; filename=a b.csv']);

  await check('GET', file + accountSas(), 200);
  await check('GET', `/?comp=list&${accountSas()}`, 200);
  await check('GET', list + accountSas({ srt: 'o' }), [403, 'AuthorizationResourceTypeMismatch']);
  await check('GET', file + accountSas({ ss: 'q' }), [403, 'AuthorizationServiceMismatch']);
  await check('PUT', file + accountSas(), permission);
  for (const sp of ['rq', 'rr']) await check('GET', file + accountSas({ sp }), failed, 'Signature fields not well formed.');
  await check('PUT', `/made?restype=container&${accountSas({ sp: 'c' })}`, 201);
  await check('DELETE', `/made?restype=container&${accountSas()}`, permission);
  await check('DELETE', `/made?restype=container&${accountSas({ sp: 'd' })}`, 202);
  await check('GET', `${file}${accountSas()}&sr=b`, gap);

  const issue = async (action, body) => { const { status, body: result } = await management('POST', `${account}/${action}${api}`, body); return status === 200 ? result : [status, result.error.code, result.error.message]; };
  const later = new Date(Date.now() + 600000).toISOString().replace(/\.\d+Z/, 'Z'), padded = encodeURIComponent(later.replace('Z', '.0000000Z'));
  const accountBody = { signedServices: 'b', signedResourceTypes: 'o', signedPermission: 'r', signedExpiry: later };
  const serviceBody = { canonicalizedResource: '/blob/tokenaccount/landing/f.txt', signedResource: 'b', signedPermission: 'r', signedExpiry: later };
  const { accountSasToken } = await issue('ListAccountSas', accountBody);
  assert.ok(accountSasToken.startsWith(`sv=2015-04-05&ss=b&srt=o&sp=r&se=${padded}&sig=`), accountSasToken.split('sig=')[0]);
  await check('GET', file + accountSasToken, 200);
  const { serviceSasToken } = await issue('ListServiceSas', serviceBody);
  assert.match(serviceSasToken, /^sv=2015-04-05&sr=b&st=[^&]+0000Z&se=[^&]+&sp=r&sig=/);
  await check('GET', file + serviceSasToken, 200);
  for (const tail of ['junk', '!', '%3D']) await check('GET', file + serviceSasToken + tail, failed, 'Signature did not match.');
  const doubled = await issue('ListServiceSas', { ...serviceBody, canonicalizedResource: '/blob/tokenaccount/landing/a//b' });
  await check('GET', `/landing/a%2F%2Fb?${doubled.serviceSasToken}`, [404, 'BlobNotFound']);
  const limited = await issue('ListServiceSas', { ...serviceBody, canonicalizedResource: '/blob/tokenaccount/landing', signedResource: 'c', signedPermission: 'rl',
    signedIp: '127.0.0.1', signedProtocol: 'https,http', rsct: 'text/csv' });
  await check('GET', list + limited.serviceSasToken, 200);
  await check('GET', list + limited.serviceSasToken, [403, 'AuthorizationSourceIPMismatch'], null, { remoteAddress: '203.0.113.1' });
  const invalid = field => [400, 'InvalidValuesForRequestParameters', `Values for request parameters are invalid: ${field}.`];
  assert.deepEqual(await issue('ListAccountSas', { ...accountBody, signedExpiry: undefined }), invalid('signedExpiry'));
  assert.deepEqual(await issue('ListAccountSas', { ...accountBody, signedPermission: 'q' }), invalid('signedPermission'));
  for (const resource of ['/blob/other/landing/f.txt', '/blob/tokenaccount/landing', 'oops/blob/tokenaccount/landing/f.txt', 7, { toString: 0 }]) {
    assert.deepEqual(await issue('ListServiceSas', { ...serviceBody, canonicalizedResource: resource }), invalid('canonicalizedResource'));
  }
  for (const [action, body] of [['ListAccountSas', accountBody], ['ListServiceSas', serviceBody]]) {
    assert.deepEqual(await issue(action, { ...body, signedStart: '2099-01-02', signedExpiry: '2099-01-01' }), invalid('signedExpiry'));
    assert.deepEqual(await issue(action, { ...body, signedExpiry: '2000-01-01' }), invalid('signedExpiry'));
    assert.deepEqual(await issue(action, { ...body, signedExpiry: '9999-12-31T23:59:59-01:00' }), invalid('signedExpiry'));
    const [last] = Object.values(await issue(action, { ...body, signedExpiry: '9999-12-31T23:59:59.9999999Z' }));
    assert.ok(last.includes('se=9999-12-31T23%3A59%3A59.9999999Z&'));
    await check('GET', file + last, 200);
  }
  assert.deepEqual(await issue('ListServiceSas', { ...serviceBody, signedIp: '999.1.1.1' }), invalid('signedIp'));
  assert.deepEqual(await issue('ListServiceSas', { ...serviceBody, rsct: 'a\nb' }), invalid('rsct'));
  for (const extra of [{ signedIdentifier: 'p' }, { keyToSign: 'key2' }, { startPk: 'a' }, { canonicalizedResource: '/queue/tokenaccount/q' }]) {
    assert.equal((await issue('ListServiceSas', { ...serviceBody, ...extra }))[0], 501);
  }
  assert.equal((await issue('ListAccountSas', { ...accountBody, signedServices: 'q' }))[0], 501);

  await check('DELETE', file + blob({ sp: 'd' }), 202);
  assert.deepEqual(events, ['PutBlob', 'PutBlob', 'PutBlob', 'DeleteBlob']);
  runtime.storageRouter.account('tokenaccount').allowSharedKeyAccess = false;
  await check('GET', file + blob(), [403, 'KeyBasedAuthenticationNotPermitted']);
});
