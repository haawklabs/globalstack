import { DataFactoryServices } from '../../azure-data-plane/src/data-factory-connectors.mjs';
import { createDatabricksWorkspaceService, databricksResourceAppId } from '../../azure-data-plane/src/databricks-workspace.mjs';
import { createDurableTaskSchedulerAuthorizer, durableTaskDataContributorRole } from '../../azure-data-plane/src/durable-task-scheduler.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAppInsightsHandler } from '../../azure-data-plane/src/app-insights-router.mjs';
import { createCognitiveServicesRouter } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { keyVaultTokenAuthorizer } from '../../azure-data-plane/src/key-vault-token-auth.mjs';
import { runBlobIndexer, validateBlobIndexerAccess } from '../../azure-data-plane/src/search-blob-indexer.mjs';
import { searchTokenAuthorizer } from '../../azure-data-plane/src/search-token-auth.mjs';
import { createServiceBusTokenAuthorizer } from '../../azure-data-plane/src/service-bus-token-auth.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { storageTokenAuthorizer } from '../../azure-data-plane/src/storage-token-auth.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000', tenantId = randomUUID();
const subscription = `/subscriptions/${subscriptionId}`, group = `${subscription}/resourceGroups/roles`;
const principal = randomUUID(), issuer = 'https://roles.example.test/';
const pair = await generateKeyPair('RS256');
const trusts = [{ issuer, tenantId, subscriptionIds: [subscriptionId], jwks: {
  keys: [{ ...await exportJWK(pair.publicKey), kid: 'roles', alg: 'RS256', use: 'sig' }],
} }];
const headersFor = async audience => ({ authorization: `Bearer ${await new SignJWT({ tid: tenantId, oid: principal })
  .setProtectedHeader({ alg: 'RS256', kid: 'roles' }).setIssuer(issuer).setAudience(audience)
  .setIssuedAt().setNotBefore('-5s').setExpirationTime('1m').sign(pair.privateKey)}` });

const grant = (store, scope, permissions, condition) => {
  const roleDefinitionId = `${subscription}/providers/Microsoft.Authorization/roleDefinitions/${randomUUID()}`;
  put(store, roleDefinitionId, 'Microsoft.Authorization/roleDefinitions', { assignableScopes: [group], permissions });
  const { id } = putAssignment(store, scope, roleDefinitionId, { condition });
  return Object.assign(() => store.resources.delete(id.toLowerCase()), {
    update: next => { store.resources.get(roleDefinitionId.toLowerCase()).properties.permissions = next; },
  });
};
const putAssignment = (store, scope, roleDefinitionId, extra) => put(store,
  `${scope}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`,
  'Microsoft.Authorization/roleAssignments', { scope, principalId: principal, roleDefinitionId, ...extra });
const builtinGrant = (store, scope, role, provisioningState) => putAssignment(store, scope,
  `${subscription}/providers/Microsoft.Authorization/roleDefinitions/${role}`, { provisioningState });

const accountName = 'rolesdata', storageId = `${group}/providers/Microsoft.Storage/storageAccounts/${accountName}`;
const blobs = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs';
const data = (...dataActions) => [{ dataActions }];
const localUrl = path => new URL(path, 'http://localhost');
const serviceTest = (name, run) => test(name, () => run(new ResourceStore()));
const resource = (store, type, name, properties = {}, rest) => put(store, `${group}/providers/${type}/${name}`, type, properties, rest).id;

function put(store, id, type, properties, rest = {}) {
  const record = { id, type, properties, ...rest };
  store.resources.set(id.toLowerCase(), record);
  return record;
}
async function send(handle, headers, method, url, body) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), { method, url, headers });
  let status;
  await handle(req, { req, setHeader() {}, writeHead(code) { status = code; return this; }, end() {} });
  return status;
}

serviceTest('a Blob add grant creates a blob and cannot overwrite it, and revocation follows the same token', async store => {
  const router = createStorageDataPlaneRouter({ store, tokenTrusts: trusts });
  router.registerStorageAccount({ accountName, resourceId: storageId });
  for (const containerName of ['allowed', 'refused']) router.registerContainer({ accountName, containerName });
  const headers = { ...await headersFor('https://storage.azure.com'), host: `${accountName}.blob.core.windows.net`, 'x-ms-blob-type': 'BlockBlob' };
  const revoke = grant(store, `${storageId}/blobServices/default/containers/allowed`, data(`${blobs}/add/action`));
  const write = (path, body) => send(router.blobHandler(), headers, 'PUT', path, body);
  assert.equal(await write('/allowed/key', 'first'), 201);
  assert.equal(await write('/allowed/key', 'replacement'), 403);
  assert.equal(await write('/refused/key', 'outside'), 403);
  assert.equal(router.serviceReadBlob({ accountName, containerName: 'allowed', blobName: 'key' }).body.toString(), 'first');
  revoke();
  assert.equal(await write('/allowed/next', 'revoked'), 403);
});

serviceTest('Table batches check every operation and Queue grants distinguish peek from receive', async store => {
  const headers = await headersFor('https://storage.azure.com');
  const account = { resourceId: storageId };
  const authorize = storageTokenAuthorizer({ store, trusts });
  const check = (service, method, path) => authorize({ service, req: { headers, method }, account, url: localUrl(path) });
  const entities = 'Microsoft.Storage/storageAccounts/tableServices/tables/entities';
  grant(store, account.resourceId, data(`${entities}/add/action`, 'Microsoft.Storage/storageAccounts/queueServices/queues/messages/read'));
  const first = await check('table', 'POST', '/$batch');
  const changes = [{ method: 'POST', headers: {} }, { method: 'DELETE', headers: {} }];
  assert.equal(first.batch(changes).status, 403);
  assert.equal(first.batch(changes.slice(0, 1)).ok, true);
  const revoke = grant(store, account.resourceId, data(`${entities}/delete`));
  assert.equal(first.batch(changes).ok, true);
  revoke();
  assert.equal(first.batch(changes).status, 403);
  assert.equal((await check('queue', 'GET', '/q/messages?peekonly=true')).ok, true);
  assert.equal((await check('queue', 'GET', '/q/messages')).status, 403);
});

serviceTest('a Search document batch needs a grant for every action and uses index scope', async store => {
  const service = { resourceId: resource(store, 'Microsoft.Search/searchServices', 'roles-search', { disableLocalAuth: true }) };
  const headers = await headersFor('https://search.azure.com'), authorize = searchTokenAuthorizer({ store, trusts });
  const check = (indexName, batch) => authorize({ req: { headers, method: 'POST' }, service, indexName, batch,
    url: localUrl(`/indexes('${indexName}')/docs/search.index`) });
  const scope = service.resourceId + '/indexes/allowed', prefix = 'Microsoft.Search/searchServices/indexes/documents';
  grant(store, scope, [{ dataActions: [`${prefix}/*`], notDataActions: [`${prefix}/delete`] }]);
  const changes = [{ '@search.action': 'upload' }, { '@search.action': 'delete' }];
  assert.equal(await check('allowed', changes.slice(0, 1)), null);
  assert.equal((await check('allowed', changes)).status, 403);
  assert.equal((await check('sibling', changes.slice(0, 1))).status, 403);
  grant(store, scope, data(`${prefix}/delete`));
  assert.equal(await check('allowed', changes), null);
});

serviceTest('the Search indexer checks its own Blob grant before listing any blobs', store => {
  const resourceId = resource(store, 'Microsoft.Search/searchServices', 'roles-search', {}, { identity: { principalId: principal } });
  const scope = storageId + '/blobServices/default/containers/landing';
  put(store, storageId, 'Microsoft.Storage/storageAccounts', {});
  const source = { definition: { credentials: { connectionString: `ResourceId=${storageId};` }, container: { name: 'landing' } } };
  const index = { fields: [{ name: 'document_id', key: true }], documents: new Map() };
  const service = { resourceId, dataSources: new Map([['source', source]]), indexes: new Map([['target', index]]) };
  const indexer = { definition: { dataSourceName: 'source', targetIndexName: 'target' }, checkpoint: new Map() };
  let reads = 0;
  const storageRouter = { searchBlobs() { reads++; return [{ name: 'one.json', body: Buffer.from('{"document_id":"one"}'), etag: '1', metadata: {} }]; } };
  const run = () => runBlobIndexer({ store, service, indexer, storageRouter });
  assert.equal(run().status, 'transientFailure');
  assert.equal(reads, 0);
  const revoke = grant(store, scope, data(`${blobs}/read`));
  assert.equal(validateBlobIndexerAccess(indexer.definition, service, store), null);
  assert.equal(run().status, 'success');
  assert.equal(index.documents.get('one').document_id, 'one');
  revoke();
  assert.equal(run().status, 'transientFailure');
  assert.equal(reads, 1);
});

serviceTest('Key Vault and Service Bus allow only the mapped permissions and reject conditional grants', async store => {
  const vaultName = 'roles-vault', resourceGroupName = 'roles';
  const id = resource(store, 'Microsoft.KeyVault/vaults', vaultName, { enableRbacAuthorization: true, tenantId });
  const vault = keyVaultTokenAuthorizer({ store, trusts }), vaultHeaders = await headersFor('https://vault.azure.net');
  const secret = (method, path = '/secrets/allowed') => vault({ req: { method, headers: vaultHeaders },
    url: localUrl(path), vault: { subscriptionId, resourceGroupName, vaultName } });
  const permissions = data('Microsoft.KeyVault/vaults/secrets/getSecret/action');
  grant(store, id, permissions, "ActionMatches{'*'}");
  assert.equal((await secret('GET')).status, 403);
  grant(store, id + '/secrets/allowed', permissions);
  assert.equal(await secret('GET'), null);
  assert.equal((await secret('GET', '/secrets')).status, 403);
  assert.equal((await secret('PUT')).status, 403);

  const namespaceId = resource(store, 'Microsoft.ServiceBus/namespaces', 'roles-bus', { disableLocalAuth: true }), queueName = 'roles';
  put(store, namespaceId + '/queues/' + queueName, 'Microsoft.ServiceBus/namespaces/queues', {});
  const bus = createServiceBusTokenAuthorizer({ store, trusts });
  const { authorization } = await headersFor('https://servicebus.azure.net');
  const check = operation => bus({ namespaceId, queueName, authorization, operation });
  const revoke = grant(store, namespaceId, data('Microsoft.ServiceBus/namespaces/messages/send/action'));
  for (const operation of ['connect', 'send']) assert.equal((await check(operation)).principal, principal, operation);
  assert.equal(await check('receive'), null);
  revoke();
  assert.equal(await check('send'), null);
});

serviceTest('Monitor and Cognitive Services evaluate custom action names independently', async store => {
  const app = `${group}/providers/Microsoft.Insights/components/roles-insights`;
  const insights = createAppInsightsHandler({ resourceStore: store, trusts,
    store: { resolveAppResource: () => app, queryApp: () => ({ status: 200, body: {} }) } });
  const query = headers => send(insights, headers, 'GET', '/v1/apps/roles/query?query=requests');
  grant(store, app, [{ actions: ['Microsoft.Insights/components/query/read'] }]);
  assert.equal(await query(await headersFor('https://api.applicationinsights.io')), 200);
  assert.equal(await query({ authorization: 'Bearer invalid' }), 401);
  const resourceId = resource(store, 'Microsoft.CognitiveServices/accounts', 'roles-ai', { disableLocalAuth: true });
  const cognitive = createCognitiveServicesRouter({ store, trusts, env: {} });
  const req = { headers: await headersFor('https://cognitiveservices.azure.com') }, account = { resourceId, kind: 'openai' };
  grant(store, resourceId, data('Microsoft.CognitiveServices/accounts/OpenAI/deployments/embeddings/action'));
  assert.equal(await cognitive.authorize(req, account, 'openai.embeddings'), true);
  for (const operation of ['openai.chat/completions', 'language.analyze']) assert.equal(await cognitive.authorize(req, account, operation), false, operation);
});

serviceTest('Data Factory uses the factory identity and distinguishes Blob creation from replacement', async store => {
  const storageRouter = createStorageDataPlaneRouter({ store });
  put(store, storageId, 'Microsoft.Storage/storageAccounts', {}, { name: accountName });
  storageRouter.registerStorageAccount({ accountName, resourceId: storageId });
  storageRouter.registerContainer({ accountName, containerName: 'landing' });
  const factory = new DataFactoryServices({ store, storageRouter, factory: { identity: { type: 'SystemAssigned', principalId: principal } } });
  const blob = await factory.blobStore({ name: 'storage', typeProperties: { serviceEndpoint: `https://${accountName}.blob.core.windows.net` } }, {});
  const create = () => blob.write('landing', 'known', Buffer.from('first'), 'text/plain');
  assert.throws(create, /permission/);
  const revoke = grant(store, storageId, data(`${blobs}/add/action`, `${blobs}/read`));
  create();
  assert.throws(create, /permission/);
  assert.equal(blob.read('landing', 'known').toString(), 'first');
  revoke();
  assert.throws(() => blob.read('landing', 'known'), /permission/);
});

serviceTest('Databricks checks live workspace admission permissions and ignores failed assignments', async store => {
  const host = 'roles.azuredatabricks.net';
  const workspace = resource(store, 'Microsoft.Databricks/workspaces', 'roles', { workspaceUrl: host });
  const databricks = createDatabricksWorkspaceService({ store, trusts });
  const headers = { ...await headersFor(databricksResourceAppId), host };
  const read = () => send(databricks.handle, headers, 'GET', '/api/2.0/clusters/list');
  const admission = 'Microsoft.Databricks/workspaces/assignWorkspaceAdmin/action';
  grant(store, workspace, [{ actions: ['Microsoft.Databricks/workspaces/read'], dataActions: ['*'] }]);
  const admit = [{ actions: [admission] }];
  grant(store, workspace, admit, 'unsupported');
  grant(store, workspace + '-other', admit);
  assert.equal(await read(), 403);
  const dbGrant = builtinGrant(store, workspace, '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', 'Failed');
  assert.equal(await read(), 403);
  dbGrant.properties.provisioningState = 'Succeeded';
  assert.equal(await read(), 200);
  store.resources.delete(dbGrant.id.toLowerCase());
  const custom = grant(store, workspace, [{ actions: ['*'] }]);
  assert.equal(await read(), 200);
  custom.update([{ actions: ['*'], notActions: [admission] }]);
  assert.equal(await read(), 403);
  custom.update(admit);
  assert.equal(await read(), 200);
});

serviceTest('Durable Task checks live permissions for each RPC and ignores pending assignments', async store => {
  const schedulerId = resource(store, 'Microsoft.DurableTask/schedulers', 'roles'), taskHub = 'jobs';
  const hubId = `${schedulerId}/taskHubs/${taskHub}`;
  put(store, hubId, 'Microsoft.DurableTask/schedulers/taskHubs', {});
  const durable = createDurableTaskSchedulerAuthorizer({ store, trusts });
  const { authorization } = await headersFor('https://durabletask.io');
  const check = rpc => durable({ schedulerId, taskHub, authorization, method: rpc.includes('/') ? rpc : `/TaskHubSidecarService/${rpc}` });
  const expect = async (allowed, ...methods) => {
    for (const method of methods) assert.deepEqual(await check(method), allowed ? { status: 'ok', principal } : { status: 'forbidden' }, method);
  };
  const taskGrant = builtinGrant(store, schedulerId, durableTaskDataContributorRole, 'Creating');
  await expect(false, 'GetWorkItems');
  taskGrant.properties.provisioningState = 'Succeeded';
  await expect(true, 'GetWorkItems');
  await expect(false, 'Unknown');
  store.resources.delete(taskGrant.id.toLowerCase());
  const prefix = 'Microsoft.DurableTask/schedulers/taskhubs/orchestrations';
  const execute = `${prefix}/execute/action`;
  grant(store, schedulerId, data(execute), 'unsupported');
  grant(store, schedulerId + '/taskHubs/other', data(execute));
  await expect(false, 'GetWorkItems');
  const custom = grant(store, hubId, data(execute));
  await expect(true, 'GetWorkItems', 'Hello');
  await expect(false, 'StartInstance', 'GetInstance');
  custom.update([{ dataActions: [`${prefix}/*`], notDataActions: [execute] }]);
  await expect(false, 'GetWorkItems');
  await expect(true, 'StartInstance', 'GetInstance');
  await expect(false, 'Unknown');
  for (const [rpc, action, refused] of [
    ['StartInstance', 'write', 'PurgeInstances'],
    ['PurgeInstances', 'delete', 'StartInstance'],
    ['GetInstance', 'read', 'QueryInstances'],
    ['QueryInstances', 'metadata/read', 'GetInstance'],
  ]) {
    custom.update(data(`${prefix}/${action}`));
    await expect(true, rpc);
    await expect(false, refused);
  }
  // The calls that the Functions host made in a recorded run.
  const host = name => `/durabletask.protos.backend.v1.BackendService/${name}`;
  custom.update(data(execute));
  await expect(true, ...['Ping', 'GetWorkItems', 'CompleteActivityWorkItem', 'CompleteOrchestrationWorkItem'].map(host));
  await expect(false, ...['GetInstance', 'CreateInstance', 'AddEvent'].map(host));
  custom.update(data(`${prefix}/*`));
  await expect(true, ...['GetInstance', 'CreateInstance', 'AddEvent'].map(host));
  await expect(false, ...['GetMetrics', 'StartMigration', 'Unknown'].map(host));
});
