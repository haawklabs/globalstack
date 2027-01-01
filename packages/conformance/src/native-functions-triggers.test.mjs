import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createEventGridRouter } from '../../azure-data-plane/src/event-grid-router.mjs';
import { createDefaultWorkloads } from '../../azure-data-plane/src/default-workloads.mjs';
import { nativeTriggerProblems, resolveNativeStorageConnections } from '../../azure-data-plane/src/native-functions-triggers.mjs';
import { blobDataRoles, queueDataContributor } from '../../azure-data-plane/src/storage-token-auth.mjs';
import { parseBlobServiceProperties, parseBlockList } from '../../azure-data-plane/src/storage-router.mjs';

// The Functions host in a native worker fires queue, blob and timer triggers itself against the emulated storage
// endpoints. These tests replay the storage calls its listeners make, with a managed-identity token, without Docker.

const sub = '00000000-0000-0000-0000-000000000000', tenant = '11111111-1111-4111-8111-111111111111';
const principal = '22222222-2222-4222-8222-222222222222';
const group = `/subscriptions/${sub}/resourceGroups/trigger-tests`;
const accountId = name => `${group}/providers/Microsoft.Storage/storageAccounts/${name}`;
const issuer = 'https://identity.globalstack.test/tenant';
const pair = await generateKeyPair('RS256', { extractable: true });
const publicKey = { ...await exportJWK(pair.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const trust = { issuer, tenantId: tenant, subscriptionIds: [sub], jwks: { keys: [publicKey] } };
const now = () => Math.floor(Date.now() / 1000);
const token = await new SignJWT({ iss: issuer, tid: tenant, oid: principal, aud: 'https://storage.azure.com/', iat: now(), nbf: now() - 1, exp: now() + 600 })
  .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).sign(pair.privateKey);

async function fixture(t) {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store, storageTokenTrusts: [trust] });
  t.after(() => runtime.dispose());
  async function listen(server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return server.address().port;
  }
  const ports = {};
  for (const service of ['blob', 'queue']) ports[service] = await listen(createServer(runtime.storageRouter[`${service}Handler`]()));
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource }));
  async function management(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${arm}${path}`, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  await management('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' });
  let roleIndex = 0;
  for (const name of ['trighost', 'trigdata']) {
    assert.ok([200, 201, 202].includes((await management('PUT', `${accountId(name)}?api-version=2023-05-01`,
      { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: { allowSharedKeyAccess: false } })).status));
    for (const role of [blobDataRoles.owner, queueDataContributor]) {
      const id = `${accountId(name)}/providers/Microsoft.Authorization/roleAssignments/00000000-0000-4000-8000-00000000000${roleIndex += 1}`;
      const result = await management('PUT', `${id}?api-version=2022-04-01`, { properties: { principalId: principal,
        roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}` } });
      assert.ok([200, 201].includes(result.status), JSON.stringify(result));
    }
  }
  function send(service, account, method, path, { headers = {}, body = '' } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: ports[service], method, path, headers: { host: `${account}.${service}.core.windows.net`,
        authorization: `Bearer ${token}`, 'x-ms-version': '2025-01-05', 'content-length': Buffer.byteLength(body), ...headers } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject); req.end(body);
    });
  }
  async function assign(account, role) {
    const id = `${accountId(account)}/providers/Microsoft.Authorization/roleAssignments/00000000-0000-4000-8000-00000000000${roleIndex += 1}`;
    assert.equal((await management('PUT', `${id}?api-version=2022-04-01`, { properties: { principalId: principal,
      roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}` } })).status, 201);
  }
  return { runtime, send, assign };
}

const message = text => `<QueueMessage><MessageText>${Buffer.from(text).toString('base64')}</MessageText></QueueMessage>`;
const blockBlob = { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'application/octet-stream' };

test('identity-based storage connections resolve only to deployed accounts in the app subscription', () => {
  const other = '33333333-3333-4333-8333-333333333333';
  const accounts = { appdata: `/subscriptions/${sub}/x/appdata`, foreign: `/subscriptions/${other}/x/foreign` };
  const router = { account: name => (accounts[name] ? { resourceId: accounts[name] } : null) };
  const resolve = settings => resolveNativeStorageConnections({ settings, router, subscriptionId: sub });
  assert.deepEqual(resolve({ Orders__queueServiceUri: 'https://appdata.queue.core.windows.net/', Uploads__serviceUri: 'https://appdata.blob.core.windows.net' }), [
    { prefix: 'Orders', surface: 'queue', account: 'appdata', unset: [], settings: ['Orders__queueServiceUri'] },
    { prefix: 'Uploads', surface: 'blob', account: 'appdata', unset: [], settings: ['Uploads__blobServiceUri', 'Uploads__serviceUri'] }]);
  // The storage extensions prefer accountName, which always means port 443, so it is replaced by service URIs.
  assert.deepEqual(resolve({ Data__accountName: 'appdata', Data__credential: 'managedidentity' }).map(item => [item.surface, item.settings, item.unset]),
    [['blob', ['Data__blobServiceUri'], ['Data__accountName']], ['queue', ['Data__queueServiceUri'], ['Data__accountName']]]);
  assert.deepEqual(resolve({ Mixed__accountName: 'foreign', Mixed__blobServiceUri: 'https://appdata.blob.core.windows.net/' }), []);
  // Host storage is wired separately; foreign, unknown, non-HTTPS and ported values are left unreachable.
  assert.deepEqual(resolve({ AzureWebJobsStorage__accountName: 'appdata', A__accountName: 'foreign', B__queueServiceUri: 'https://missing.queue.core.windows.net/',
    C__blobServiceUri: 'http://appdata.blob.core.windows.net/', D__queueServiceUri: 'https://appdata.queue.core.windows.net:8443/',
    E__blobServiceUri: 'https://appdata.blob.core.windows.net.example.test/', F: 'DefaultEndpointsProtocol=https;AccountName=appdata;AccountKey=a2V5' }), []);
});

test('trigger and binding problems name what a native worker cannot reach', () => {
  const fn = (name, ...bindings) => ({ name, config: { bindings } });
  const functions = [
    fn('hello', { type: 'httpTrigger', direction: 'in' }, { type: 'http', direction: 'out' }),
    fn('tick', { type: 'timerTrigger', direction: 'in', schedule: '*/5 * * * * *' }),
    fn('orders', { type: 'queueTrigger', direction: 'in', queueName: 'orders' }, { type: 'queue', direction: 'out', connection: 'Data', queueName: 'done' }),
    fn('uploads', { type: 'blobTrigger', direction: 'in', path: 'uploads/{name}', connection: 'Data' }, { type: 'blob', direction: 'out', connection: 'Elsewhere', path: 'x/{name}' }),
    fn('legacy', { type: 'queueTrigger', direction: 'in', connection: 'Legacy' }),
    fn('grid', { type: 'eventGridTrigger', direction: 'in' }),
    fn('gridBlob', { type: 'blobTrigger', direction: 'in', source: 'EventGrid', path: 'a/{name}' }),
    fn('bus', { type: 'serviceBusTrigger', direction: 'in', connection: 'TICKETS', queueName: 'q' }),
    fn('hub', { type: 'eventHubTrigger', direction: 'in' }),
  ];
  const problems = nativeTriggerProblems(functions, { blob: ['AzureWebJobsStorage', 'Data'], queue: ['AzureWebJobsStorage', 'Data', 'AzureWebJobsLegacy'], serviceBus: [] });
  assert.deepEqual(problems.map(item => item.functionName), ['uploads', 'gridBlob', 'bus', 'hub']);
  assert.match(problems[0].reason, /^blob connection Elsewhere does not name an identity-based blob endpoint/);
  assert.match(problems[1].reason, /source EventGrid is not delivered/);
  assert.match(problems[2].reason, /needs an AMQP listener/);
  assert.deepEqual(nativeTriggerProblems(functions.slice(7, 8), { serviceBus: ['TICKETS'] }), []);
});

test('queue trigger: the host can receive, renew, delete and poison messages, and the output binding can send', async t => {
  const { send } = await fixture(t);
  assert.equal((await send('queue', 'trighost', 'PUT', '/orders')).status, 201);
  assert.equal((await send('queue', 'trighost', 'POST', '/orders/messages', { body: message('order-1') })).status, 201);
  // QueueListener polls a batch with a visibility timeout and reads the base64 body.
  const received = await send('queue', 'trighost', 'GET', '/orders/messages?numofmessages=16&visibilitytimeout=600');
  assert.equal(received.status, 200);
  const id = /<MessageId>([^<]+)<\/MessageId>/.exec(received.body)[1];
  let pop = /<PopReceipt>([^<]+)<\/PopReceipt>/.exec(received.body)[1];
  assert.equal(Buffer.from(/<MessageText>([^<]+)<\/MessageText>/.exec(received.body)[1], 'base64').toString(), 'order-1');
  assert.match((await send('queue', 'trighost', 'GET', '/orders/messages?numofmessages=16&visibilitytimeout=600')).body, /<QueueMessagesList><\/QueueMessagesList>/);
  const renewed = await send('queue', 'trighost', 'PUT', `/orders/messages/${id}?popreceipt=${encodeURIComponent(pop)}&visibilitytimeout=600`);
  assert.equal(renewed.status, 204);
  pop = renewed.headers['x-ms-popreceipt'];
  // A failing message goes to <queue>-poison, which the host creates if it is missing.
  for (const status of [201, 204]) assert.equal((await send('queue', 'trighost', 'PUT', '/orders-poison')).status, status);
  assert.equal((await send('queue', 'trighost', 'POST', '/orders-poison/messages', { body: message('order-1') })).status, 201);
  assert.equal((await send('queue', 'trighost', 'DELETE', `/orders/messages/${id}?popreceipt=${encodeURIComponent(pop)}`)).status, 204);
  // A queue output binding on another connection creates its queue if needed and sends.
  assert.equal((await send('queue', 'trigdata', 'PUT', '/processed')).status, 201);
  assert.equal((await send('queue', 'trigdata', 'POST', '/processed/messages', { body: message('done') })).status, 201);
  assert.equal((await send('queue', 'trigdata', 'GET', '/processed?comp=metadata')).headers['x-ms-approximate-messages-count'], '1');
});

test('blob trigger: the host can read service properties, scan, keep receipts and write output blobs', async t => {
  const { send, assign } = await fixture(t);
  // The host needs management permissions for service settings in addition to its data role.
  assert.equal((await send('blob', 'trigdata', 'GET', '/?restype=service&comp=properties')).status, 403);
  await assign('trigdata', 'acdd72a7-3385-48ef-bd42-f606fba81ae7');
  const properties = await send('blob', 'trigdata', 'GET', '/?restype=service&comp=properties');
  assert.equal(properties.status, 200);
  assert.match(properties.body, /<Logging><Version>1\.0<\/Version><Read>false<\/Read><Write>false<\/Write>/);
  const update = await send('blob', 'trigdata', 'PUT', '/?restype=service&comp=properties', { body: properties.body.replace('<Write>false</Write>', '<Write>true</Write>') });
  assert.equal(update.status, 403);
  assert.equal(update.headers['x-ms-error-code'], 'AuthorizationPermissionMismatch');
  assert.equal((await send('blob', 'trigdata', 'GET', '/$logs?restype=container&comp=list&prefix=blob/')).status, 404);
  // Storage Account Contributor holds the management permission, and the log container appears with the first setting.
  await assign('trigdata', '17d1049b-9a84-46fb-8f53-869881c3d3ab');
  const enabled = properties.body.replace('<Write>false</Write>', '<Write>true</Write>');
  assert.equal((await send('blob', 'trigdata', 'PUT', '/?restype=service&comp=properties', { body: enabled })).status, 202);
  assert.equal((await send('blob', 'trigdata', 'GET', '/?restype=service&comp=properties')).body, enabled);
  assert.equal((await send('blob', 'trigdata', 'GET', '/$logs?restype=container&comp=list&prefix=blob/')).status, 200);
  assert.equal((await send('blob', 'trighost', 'PUT', '/?restype=service&comp=properties', { body: enabled })).status, 403);
  const metrics = await send('blob', 'trigdata', 'PUT', '/?restype=service&comp=properties', { body: enabled.replace('<HourMetrics><Version>1.0</Version><Enabled>false', '<HourMetrics><Version>1.0</Version><Enabled>true') });
  assert.equal(metrics.status, 501);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/?restype=service&comp=properties', { body: '<Logging>' })).status, 400);
  for (const container of ['uploads', 'results']) assert.equal((await send('blob', 'trigdata', 'PUT', `/${container}?restype=container`)).status, 201);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/uploads/a.txt', { headers: blockBlob, body: 'hello' })).status, 201);
  const listing = await send('blob', 'trigdata', 'GET', '/uploads?restype=container&comp=list&include=metadata');
  assert.match(listing.body, /<Name>a\.txt<\/Name>.*<Last-Modified>[^<]+<\/Last-Modified><Etag>([^<]+)<\/Etag>/);
  const etag = /<Etag>([^<]+)<\/Etag>/.exec(listing.body)[1];
  // Scan state and receipts live in azure-webjobs-hosts on host storage; a receipt is created once and leased while it runs.
  assert.equal((await send('blob', 'trighost', 'PUT', '/azure-webjobs-hosts?restype=container')).status, 201);
  const receipt = `/azure-webjobs-hosts/blobreceipts/host-id/Host.Functions.uploads/${etag}/uploads/a.txt`;
  assert.equal((await send('blob', 'trighost', 'PUT', receipt, { headers: { ...blockBlob, 'if-none-match': '*' } })).status, 201);
  assert.equal((await send('blob', 'trighost', 'PUT', receipt, { headers: { ...blockBlob, 'if-none-match': '*' } })).headers['x-ms-error-code'], 'BlobAlreadyExists');
  const lease = await send('blob', 'trighost', 'PUT', `${receipt}?comp=lease`, { headers: { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '60' } });
  assert.equal(lease.status, 201);
  const leaseId = lease.headers['x-ms-lease-id'];
  assert.equal((await send('blob', 'trighost', 'PUT', `${receipt}?comp=metadata`, { headers: { 'x-ms-lease-id': leaseId, 'x-ms-meta-iscompleted': 'true' } })).status, 200);
  assert.equal((await send('blob', 'trighost', 'PUT', `${receipt}?comp=lease`, { headers: { 'x-ms-lease-action': 'release', 'x-ms-lease-id': leaseId } })).status, 200);
  const info = await send('blob', 'trighost', 'PUT', '/azure-webjobs-hosts/blobscaninfo/host-id/trigdata/uploads', { headers: { ...blockBlob, 'if-none-match': '*' }, body: '{}' });
  assert.equal(info.status, 201);
  assert.equal((await send('blob', 'trighost', 'PUT', '/azure-webjobs-hosts/blobscaninfo/host-id/trigdata/uploads', { headers: { ...blockBlob, 'if-match': info.headers.etag }, body: '{"x":1}' })).status, 201);
  assert.equal((await send('blob', 'trigdata', 'GET', '/uploads/a.txt', { headers: { 'x-ms-range': 'bytes=0-1048575' } })).body, 'hello');
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results/blob-a.txt', { headers: blockBlob, body: 'HELLO' })).status, 201);
});

test('blob output: the host stages blocks and commits a block list', async t => {
  const { send } = await fixture(t);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results?restype=container')).status, 201);
  const id = text => encodeURIComponent(Buffer.from(text).toString('base64'));
  const list = (...entries) => `<?xml version="1.0" encoding="utf-8"?><BlockList>${entries.map(([kind, text]) => `<${kind}>${Buffer.from(text).toString('base64')}</${kind}>`).join('')}</BlockList>`;
  const commit = (body, headers = {}) => send('blob', 'trigdata', 'PUT', '/results/out.txt?comp=blocklist', { headers, body });
  const staged = await send('blob', 'trigdata', 'PUT', `/results/out.txt?comp=block&blockid=${id('block-1')}`, { body: 'hello ' });
  assert.equal(staged.status, 201);
  assert.equal(staged.headers['content-md5'], '+BSJN3e8wilf/wXwDlCNpg==');
  assert.equal((await send('blob', 'trigdata', 'PUT', `/results/out.txt?comp=block&blockid=${id('block-2')}`, { body: 'world' })).status, 201);
  // Staged blocks are not a blob until they are committed.
  assert.equal((await send('blob', 'trigdata', 'HEAD', '/results/out.txt')).status, 404);
  assert.equal((await commit(list(['Latest', 'block-1'], ['Latest', 'missing']))).headers['x-ms-error-code'], 'InvalidBlockList');
  const committed = await commit(list(['Latest', 'block-1'], ['Uncommitted', 'block-2']), { 'x-ms-blob-content-type': 'text/plain', 'x-ms-meta-origin': 'binding' });
  assert.equal(committed.status, 201);
  const read = await send('blob', 'trigdata', 'GET', '/results/out.txt');
  assert.equal(read.body, 'hello world');
  assert.equal(read.headers['content-type'], 'text/plain');
  assert.equal(read.headers['x-ms-meta-origin'], 'binding');
  assert.equal(read.headers.etag, committed.headers.etag);
  // A later list can reuse committed blocks, reorder them and add a new one; uncommitted blocks are gone after a commit.
  assert.equal((await commit(list(['Uncommitted', 'block-1']))).headers['x-ms-error-code'], 'InvalidBlockList');
  assert.equal((await send('blob', 'trigdata', 'PUT', `/results/out.txt?comp=block&blockid=${id('block-3')}`, { body: '!' })).status, 201);
  assert.equal((await commit(list(['Committed', 'block-2'], ['Committed', 'block-1'], ['Latest', 'block-3']), { 'if-match': committed.headers.etag })).status, 201);
  assert.equal((await send('blob', 'trigdata', 'GET', '/results/out.txt')).body, 'worldhello !');
  assert.equal((await commit(list(['Committed', 'block-3']), { 'if-match': committed.headers.etag })).status, 412);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results/out.txt?comp=block&blockid=not-base64', { body: 'x' })).status, 400);
  assert.equal((await commit('<BlockList><Other>x</Other></BlockList>')).headers['x-ms-error-code'], 'InvalidXmlDocument');
  // A leased blob takes blocks and a block list only with its lease.
  const lease = await send('blob', 'trigdata', 'PUT', '/results/out.txt?comp=lease', { headers: { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '15' } });
  assert.equal((await commit(list(['Committed', 'block-3']))).status, 412);
  assert.equal((await commit(list(['Committed', 'block-3']), { 'x-ms-lease-id': lease.headers['x-ms-lease-id'] })).status, 201);
  assert.equal((await send('blob', 'trigdata', 'GET', '/results/out.txt')).body, '!');
  assert.equal((await commit('<BlockList />', { 'x-ms-lease-id': lease.headers['x-ms-lease-id'] })).status, 201);
  assert.equal((await send('blob', 'trigdata', 'GET', '/results/out.txt')).body, '');
});

test('block list and service properties documents parse in linear time', () => {
  const timed = run => { const started = performance.now(); const result = run(); return [result, performance.now() - started]; };
  const cases = [
    () => parseBlockList(' '.repeat(80 * 1024)),
    () => parseBlockList(`${' '.repeat(80 * 1024)}<BlockList>${' '.repeat(80 * 1024)}`),
    () => parseBlobServiceProperties('<Logging>'.repeat(40000)),
    () => parseBlobServiceProperties(`<StorageServiceProperties>${'<Logging>'.repeat(40000)}</StorageServiceProperties>`),
    () => parseBlobServiceProperties(' '.repeat(80 * 1024)),
  ];
  for (const run of cases) {
    const [result, elapsed] = timed(run);
    assert.ok(result === null || Object.keys(result).length === 0, JSON.stringify(result));
    assert.ok(elapsed < 500, `parsed in ${elapsed} ms`);
  }
  const id = Buffer.from('a').toString('base64');
  assert.deepEqual(parseBlockList(`\n<?xml version="1.0"?>\n<BlockList>\n <Latest>${id}</Latest>\n <Committed> ${id} </Committed>\n</BlockList>\n`),
    [{ source: 'Latest', id }, { source: 'Committed', id }]);
  assert.deepEqual(parseBlockList('<BlockList/>'), []);
  assert.deepEqual(parseBlockList('<BlockList> </BlockList>'), []);
  for (const bad of ['<BlockList>', '<BlockList></BlockList', `<BlockList><Latest>${id}</Latest>x</BlockList>`, `<BlockList><Latest>${id}</Committed></BlockList>`, '<?xml <BlockList />'])
    assert.equal(parseBlockList(bad), null, bad);
  assert.deepEqual(parseBlockList(`<BlockList>${`<Latest>${id}</Latest>`.repeat(3)}</BlockList>`, 2), { tooLong: true });
  assert.deepEqual(parseBlobServiceProperties('<?xml version="1.0"?> <StorageServiceProperties />'), {});
});

test('single uploads and the total of committed blobs are bounded', async t => {
  const { send, assign, runtime } = await fixture(t);
  await assign('trigdata', '17d1049b-9a84-46fb-8f53-869881c3d3ab');
  const router = runtime.storageRouter, limits = router.limits;
  assert.equal(limits.committedBytes, 1024 ** 3);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/capped?restype=container')).status, 201);
  const put = (blob, body) => send('blob', 'trigdata', 'PUT', `/capped/${blob}`, { body, headers: { 'x-ms-blob-type': 'BlockBlob' } });
  const code = async response => { const res = await response; return [res.status, res.headers['x-ms-error-code']]; };
  const base = router.committedBytes();

  Object.assign(limits, { blobBytes: 8, committedBytes: base + 12 });
  assert.deepEqual(await code(put('big.txt', '123456789')), [413, 'RequestBodyTooLarge']);
  assert.equal((await send('blob', 'trigdata', 'GET', '/capped/big.txt')).status, 404);
  assert.equal((await put('a.txt', '12345678')).status, 201);
  assert.deepEqual(await code(put('b.txt', '12345')), [413, 'RequestBodyTooLarge']);
  assert.equal((await put('b.txt', '1234')).status, 201);
  assert.equal(router.committedBytes(), base + 12);
  // Replacing a blob frees its old content first.
  assert.equal((await put('a.txt', 'abcdefgh')).status, 201);
  assert.equal(router.committedBytes(), base + 12);

  // A block list commit counts against the same total.
  const id = Buffer.from('one').toString('base64');
  assert.equal((await send('blob', 'trigdata', 'PUT', `/capped/c.txt?comp=block&blockid=${encodeURIComponent(id)}`, { body: 'x' })).status, 201);
  assert.deepEqual(await code(send('blob', 'trigdata', 'PUT', '/capped/c.txt?comp=blocklist', { body: `<BlockList><Latest>${id}</Latest></BlockList>` })), [413, 'RequestBodyTooLarge']);
  assert.equal((await send('blob', 'trigdata', 'DELETE', '/capped/b.txt')).status, 202);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/capped/c.txt?comp=blocklist', { body: `<BlockList><Latest>${id}</Latest></BlockList>` })).status, 201);
  assert.equal(router.committedBytes(), base + 9);
});

test('block uploads are bounded and staged blocks do not outlive their blob', async t => {
  const { send, assign, runtime } = await fixture(t);
  await assign('trigdata', '17d1049b-9a84-46fb-8f53-869881c3d3ab');
  const router = runtime.storageRouter, limits = router.limits;
  assert.deepEqual([limits.blockBytes, limits.blobBytes, limits.uncommittedBytesPerAccount, limits.uncommittedBlocksPerBlob, limits.blockListEntries, limits.blockListBytes, limits.servicePropertiesBytes],
    [32 * 1024 ** 2, 256 * 1024 ** 2, 256 * 1024 ** 2, 100000, 50000, 8 * 1024 ** 2, 64 * 1024]);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results?restype=container')).status, 201);
  const id = text => encodeURIComponent(Buffer.from(text).toString('base64'));
  const list = (...entries) => `<BlockList>${entries.map(([kind, text]) => `<${kind}>${Buffer.from(text).toString('base64')}</${kind}>`).join('')}</BlockList>`;
  const stage = (blob, block, body, headers) => send('blob', 'trigdata', 'PUT', `/results/${blob}?comp=block&blockid=${id(block)}`, { body, headers });
  const commit = (blob, body, headers) => send('blob', 'trigdata', 'PUT', `/results/${blob}?comp=blocklist`, { body, headers });
  const code = async response => [(await response).status, (await response).headers['x-ms-error-code']];
  const stagedBytes = () => router.stagedBlocks.get(router.account('trigdata'))?.bytes ?? 0;

  // A lease ID on a blob that does not exist is a failed precondition, as on Azure.
  const lease = { 'x-ms-lease-id': '33333333-3333-4333-8333-333333333333' };
  assert.deepEqual(await code(stage('none.txt', 'a', 'x', lease)), [412, 'LeaseNotPresentWithBlobOperation']);
  assert.deepEqual(await code(commit('none.txt', '<BlockList />', lease)), [412, 'LeaseNotPresentWithBlobOperation']);
  assert.equal(stagedBytes(), 0);

  Object.assign(limits, { blockBytes: 8, uncommittedBlocksPerBlob: 2, uncommittedBytesPerAccount: 3 * 1024, blobBytes: 10, blockListEntries: 4, blockListBytes: 1024, servicePropertiesBytes: 64 });
  assert.deepEqual(await code(stage('a.txt', 'one', '123456789')), [413, 'RequestBodyTooLarge']);
  assert.equal((await stage('a.txt', 'one', '1234')).status, 201);
  assert.equal((await stage('a.txt', 'two', '5678')).status, 201);
  assert.deepEqual(await code(stage('a.txt', 'three', 'x')), [409, 'BlockCountExceedsLimit']);
  assert.equal((await stage('a.txt', 'two', 'abcd')).status, 201);
  // Every block counts as at least 1 KiB against the account's uncommitted bytes.
  assert.equal((await stage('b.txt', 'one', 'x')).status, 201);
  assert.deepEqual(await code(stage('c.txt', 'one', 'x')), [413, 'RequestBodyTooLarge']);
  assert.equal(stagedBytes(), 3 * 1024);

  // The same block listed often enough to pass the blob size limit is refused before it is copied.
  assert.deepEqual(await code(commit('a.txt', list(['Latest', 'one'], ['Latest', 'one'], ['Latest', 'one']))), [413, 'RequestBodyTooLarge']);
  assert.deepEqual(await code(commit('a.txt', list(...Array(5).fill(['Latest', 'one'])))), [400, 'BlockListTooLong']);
  assert.deepEqual(await code(commit('a.txt', `<BlockList>${' '.repeat(1024)}</BlockList>`)), [413, 'RequestBodyTooLarge']);
  assert.deepEqual(await code(send('blob', 'trigdata', 'PUT', '/?restype=service&comp=properties', { body: `<StorageServiceProperties>${' '.repeat(64)}</StorageServiceProperties>` })), [413, 'RequestBodyTooLarge']);
  assert.equal((await send('blob', 'trigdata', 'HEAD', '/results/a.txt')).status, 404);

  // Put Block List stores the blob properties it is sent, and frees the uncommitted blocks.
  const properties = { 'x-ms-blob-content-type': 'text/csv', 'x-ms-blob-content-md5': 'AAAAAAAAAAAAAAAAAAAAAA==', 'x-ms-blob-content-encoding': 'identity',
    'x-ms-blob-content-language': 'en-GB', 'x-ms-blob-cache-control': 'max-age=60', 'x-ms-blob-content-disposition': 'attachment; filename="a.csv"' };
  assert.equal((await commit('a.txt', list(['Uncommitted', 'one'], ['Uncommitted', 'two']), properties)).status, 201);
  assert.equal(stagedBytes(), 1024);
  for (const method of ['GET', 'HEAD']) {
    const read = await send('blob', 'trigdata', method, '/results/a.txt');
    assert.deepEqual(['content-type', 'content-md5', 'content-encoding', 'content-language', 'cache-control', 'content-disposition'].map(name => read.headers[name]),
      ['text/csv', 'AAAAAAAAAAAAAAAAAAAAAA==', 'identity', 'en-GB', 'max-age=60', 'attachment; filename="a.csv"']);
    if (method === 'GET') assert.equal(read.body, '1234abcd');
  }
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results/plain.txt', { headers: { ...blockBlob, 'x-ms-blob-cache-control': 'no-store' }, body: 'p' })).status, 201);
  assert.equal((await send('blob', 'trigdata', 'HEAD', '/results/plain.txt')).headers['cache-control'], 'no-store');
  assert.equal((await send('blob', 'trigdata', 'HEAD', '/results/plain.txt')).headers['content-md5'], createHash('md5').update('p').digest('base64'));

  // Put Blob and Delete Blob discard the blocks staged for that blob.
  const invalid = [400, 'InvalidBlockList'];
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results/b.txt', { headers: blockBlob, body: 'whole' })).status, 201);
  assert.deepEqual(await code(commit('b.txt', list(['Uncommitted', 'one']))), invalid);
  assert.equal((await stage('b.txt', 'one', 'x')).status, 201);
  assert.equal((await send('blob', 'trigdata', 'DELETE', '/results/b.txt')).status, 202);
  assert.deepEqual(await code(commit('b.txt', list(['Uncommitted', 'one']))), invalid);
  assert.equal(stagedBytes(), 0);

  // A container created again cannot commit blocks staged in the one it replaced.
  assert.equal((await stage('d.txt', 'one', 'x')).status, 201);
  assert.equal((await send('blob', 'trigdata', 'DELETE', '/results?restype=container')).status, 202);
  assert.equal(stagedBytes(), 0);
  assert.equal((await send('blob', 'trigdata', 'PUT', '/results?restype=container')).status, 201);
  assert.deepEqual(await code(commit('d.txt', list(['Uncommitted', 'one']))), invalid);

  // Uncommitted blocks are dropped a week after the last one was staged, here and for other blobs of the account.
  assert.equal((await stage('e.txt', 'one', 'x')).status, 201);
  assert.equal((await stage('f.txt', 'one', 'x')).status, 201);
  const day = 24 * 60 * 60 * 1000;
  router.now = () => Date.now() + 6 * day;
  assert.equal((await stage('e.txt', 'two', 'y')).status, 201);
  router.now = () => Date.now() + 8 * day;
  assert.equal((await stage('g.txt', 'one', 'z')).status, 201);
  assert.equal(stagedBytes(), 3 * 1024);
  router.now = () => Date.now() + 16 * day;
  assert.deepEqual(await code(commit('e.txt', list(['Uncommitted', 'one']))), invalid);
  assert.equal(stagedBytes(), 0);
});

test('timer trigger: one host holds the schedule lock and records its last run', async t => {
  const { send } = await fixture(t);
  assert.equal((await send('blob', 'trighost', 'PUT', '/azure-webjobs-hosts?restype=container')).status, 201);
  const lock = '/azure-webjobs-hosts/locks/host-id/Host.Functions.tick.Listener';
  assert.equal((await send('blob', 'trighost', 'PUT', lock, { headers: { ...blockBlob, 'if-none-match': '*' } })).status, 201);
  const held = await send('blob', 'trighost', 'PUT', `${lock}?comp=lease`, { headers: { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '15' } });
  assert.equal(held.status, 201);
  assert.equal((await send('blob', 'trighost', 'PUT', `${lock}?comp=lease`, { headers: { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '15' } })).headers['x-ms-error-code'], 'LeaseAlreadyPresent');
  assert.equal((await send('blob', 'trighost', 'PUT', `${lock}?comp=lease`, { headers: { 'x-ms-lease-action': 'renew', 'x-ms-lease-id': held.headers['x-ms-lease-id'] } })).status, 200);
  const status = '/azure-webjobs-hosts/timers/host-id/Host.Functions.tick/status';
  assert.equal((await send('blob', 'trighost', 'GET', status)).status, 404);
  assert.equal((await send('blob', 'trighost', 'PUT', status, { headers: blockBlob, body: '{"Last":"2026-01-01T00:00:00Z"}' })).status, 201);
  assert.equal((await send('blob', 'trighost', 'GET', status)).body, '{"Last":"2026-01-01T00:00:00Z"}');
});

test('Event Grid trigger: a custom topic delivers EventGridEvent events to a function destination after the publish', async () => {
  const reports = [], delivered = [];
  const functionId = `${group}/providers/Microsoft.Web/sites/app/functions/gridIn`;
  const site = { properties: {} };
  const store = { resources: new Map([[`${group}/providers/Microsoft.Web/sites/app`.toLowerCase(), site]]) };
  const router = createEventGridRouter({ store, report: message => reports.push(message) });
  const topicId = `${group}/providers/Microsoft.EventGrid/topics/orders`;
  router.registerTopic({ topicName: 'orders', key1: 'key-one', resourceId: topicId });
  router.registerSubscription({ topicName: 'orders', subscriptionName: 'to-function', destination: { endpointType: 'AzureFunction', properties: { resourceId: functionId } } });
  const publish = (events, overload) => new Promise((resolve, reject) => {
    const server = createServer(router.handler());
    server.listen(0, '127.0.0.1', () => {
      const body = JSON.stringify(events);
      const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: `/api/events?api-version=2018-01-01${overload ? `&overload=${overload}` : ''}`,
        headers: { host: 'orders.westus2-1.eventgrid.azure.net', 'aeg-sas-key': 'key-one', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        res.resume(); res.on('end', () => { server.close(); resolve(res.statusCode); });
      });
      req.on('error', reject); req.end(body);
    });
  });
  const event = id => ({ id, subject: 'orders/1', eventType: 'Order.Created', eventTime: new Date().toISOString(), dataVersion: '1', data: { n: 1 } });
  assert.equal(await publish([event('a')]), 200);
  await router.settled();
  assert.deepEqual(router.diagnostics.map(item => [item.eventId, item.state, item.reason]), [['a', 'dropped', 'no Functions runtime is attached']]);
  router.functionsRouter = { deliverEventGrid: async (id, sent) => { delivered.push([id, sent.id, sent.topic, sent.metadataVersion]); return sent.id === 'b' ? { status: 200 } : { reason: 'NativeEventGridTriggerNotRegistered' }; } };
  assert.equal(await publish([event('b'), event('c')]), 200);
  await router.settled();
  assert.deepEqual(delivered, [[functionId, 'b', topicId, '1'], [functionId, 'c', topicId, '1']]);
  assert.deepEqual(router.diagnostics.slice(1).map(item => [item.eventId, item.state]), [['b', 'delivered'], ['c', 'failed']]);
  assert.equal(await publish([{ sub: 's', type: 't', ver: '1', data: {} }], 'customEvent'), 200);
  await router.settled();
  assert.equal(delivered.length, 2);
  assert.equal(reports.length, 3);
  assert.match(reports[1], /subscription to-function on topic orders did not deliver to .*gridIn: NativeEventGridTriggerNotRegistered/);

  // A site closed to public network access takes no delivery, as for storage events.
  site.properties.publicNetworkAccess = 'Disabled';
  assert.equal(await publish([event('d')]), 200);
  await router.settled();
  assert.equal(delivered.length, 2);
  assert.deepEqual([router.diagnostics.at(-1).eventId, router.diagnostics.at(-1).state, router.diagnostics.at(-1).reason], ['d', 'failed', 'NativeFunctionDestinationUnavailable']);
  delete site.properties.publicNetworkAccess;

  // At most 8 deliveries run at once and 1,000 events wait; the rest are dropped with a diagnostic.
  let running = 0, most = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  router.functionsRouter = { deliverEventGrid: async () => { most = Math.max(most, running += 1); await gate; running -= 1; return { status: 200 }; } };
  reports.length = 0;
  assert.equal(await publish(Array.from({ length: 600 }, (_, index) => event(`q${index}`))), 200);
  assert.equal(await publish(Array.from({ length: 600 }, (_, index) => event(`r${index}`))), 200);
  assert.deepEqual([running, router.functionDeliveries.size, router.functionQueue.length], [8, 8, 1000]);
  assert.equal(reports.length, 192);
  assert.match(reports[0], /the function delivery queue is full/);
  release();
  await router.settled();
  assert.deepEqual([most, router.functionQueue.length, router.diagnostics.filter(item => item.state === 'delivered').length], [8, 0, 1000]);
});

test('Service Bus trigger: the default process logs why it cannot run and keeps serving the app', async () => {
  const reports = [];
  const triggerProblems = nativeTriggerProblems([{ name: 'ticketIntake', config: { bindings: [{ type: 'serviceBusTrigger', direction: 'in', connection: 'TICKETS', queueName: 'tickets' }] } }],
    { blob: ['AzureWebJobsStorage'], queue: ['AzureWebJobsStorage'], serviceBus: [] });
  const workloads = createDefaultWorkloads({ store: new ResourceStore(), identityService: {}, runtime: () => ({ storageRouter: { account: () => null } }), directory: '/workloads',
    dockerWorkloads: true, report: message => reports.push(message), exec: async () => ({ stdout: `sha256:${'b'.repeat(64)}\n` }),
    factories: { functions: () => async () => ({ origin: 'http://127.0.0.1:1', triggerProblems, dispose: async () => {} }) } });
  const id = `${group}/providers/Microsoft.Web/sites/support`;
  const worker = await workloads.nativeFunctionsProvisioner({ resource: { id, properties: { siteConfig: { linuxFxVersion: 'DOCKER|support:local' } } }, signal: new AbortController().signal });
  assert.equal(worker.origin, 'http://127.0.0.1:1');
  assert.deepEqual(reports, [`[globalstack] Function App ${id} function ticketIntake will not run: serviceBusTrigger needs an AMQP listener for its namespace, which this process does not run.`]);
});
