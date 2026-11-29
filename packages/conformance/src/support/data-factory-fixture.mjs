import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ResourceStore } from '../../../core/src/resource-store.mjs';
import { createArmServer } from '../../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../../azure-data-plane/src/emulator-runtime.mjs';
import { createDataFactoryRunner } from '../../../azure-data-plane/src/data-factory-runner.mjs';
import { blobDataRoles } from '../../../azure-data-plane/src/storage-token-auth.mjs';
import { storageExchange } from './storage-http.mjs';

export const sub = '00000000-0000-0000-0000-000000000000';
export const group = `/subscriptions/${sub}/resourceGroups/adf-tests`;
export const factoryId = name => `${group}/providers/Microsoft.DataFactory/factories/${name}`;
const api = 'api-version=2018-06-01';

// In-process ARM, storage router and Data Factory runner. Runner options
// (clock, sleep, sqlClientFactory, fetch, tokenProvider) are injectable.
export async function dataFactoryFixture(t, runnerOptions = {}) {
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  const runner = createDataFactoryRunner({ store, storageRouter: runtime.storageRouter, keyVaultRouter: runtime.keyVaultRouter,
    sleep: async () => {}, ...runnerOptions });
  t.after(async () => { runner.dispose(); await runtime.dispose(); });
  async function listen(server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
  }
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, dataFactoryRunner: runner }));
  const blobOrigin = await listen(createServer(runtime.storageRouter.blobHandler()));

  async function management(method, path, body) {
    const separator = path.includes('?') ? '&' : '?';
    const res = await fetch(`${arm}${path}${path.includes('api-version') ? '' : `${separator}${api}`}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const ok = async (method, path, body) => {
    const result = await management(method, path, body);
    assert.ok(result.status < 300, `${method} ${path} -> ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  };
  await ok('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' });

  async function storageAccount(name, containers = [], properties = {}) {
    const id = `${group}/providers/Microsoft.Storage/storageAccounts/${name}`;
    await ok('PUT', `${id}?api-version=2023-05-01`, { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties });
    store.completeAsyncProvisioning();
    for (const container of containers) await ok('PUT', `${id}/blobServices/default/containers/${container}?api-version=2023-05-01`, { properties: {} });
    const key = store.listStorageAccountKeys({ subscriptionId: sub, resourceGroupName: 'adf-tests', providerNamespace: 'Microsoft.Storage',
      typePath: `storageAccounts/${name}` }).keys[0].value;
    return { id, key, name };
  }
  async function putBlob(account, container, blobName, body) {
    const result = await storageExchange({ account: account.name, key: account.key, surface: 'blob', origin: `${blobOrigin}/`, method: 'PUT',
      path: `/${container}/${blobName}`, headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' }, body });
    assert.equal(result.status, 201, result.body);
  }
  async function getBlob(account, container, blobName) {
    return storageExchange({ account: account.name, key: account.key, surface: 'blob', origin: `${blobOrigin}/`, method: 'GET', path: `/${container}/${blobName}` });
  }
  async function grant(principalId, scope, roleId = blobDataRoles.contributor, name = crypto.randomUUID()) {
    await ok('PUT', `${scope}/providers/Microsoft.Authorization/roleAssignments/${name}?api-version=2022-04-01`, { properties: {
      principalId, roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${roleId}` } });
  }
  async function factory(name = 'adf1', body = {}) {
    return ok('PUT', factoryId(name), { location: 'westus2', identity: { type: 'SystemAssigned' }, ...body });
  }
  const child = (factoryName, kind, name) => `${factoryId(factoryName)}/${kind}/${name}`;
  async function startRun(factoryName, pipeline, parameters = {}) {
    const result = await ok('POST', `${child(factoryName, 'pipelines', pipeline)}/createRun`, parameters);
    assert.match(result.runId, /^[0-9a-f-]{36}$/);
    return result.runId;
  }
  async function waitRun(factoryName, runId) {
    await runner.waitForRun({ subscriptionId: sub, resourceGroupName: 'adf-tests', factoryName }, runId);
    return ok('GET', `${factoryId(factoryName)}/pipelineruns/${runId}`);
  }
  async function runPipeline(factoryName, pipeline, parameters = {}) {
    return waitRun(factoryName, await startRun(factoryName, pipeline, parameters));
  }
  async function activityRuns(factoryName, runId, filters = []) {
    const body = await ok('POST', `${factoryId(factoryName)}/pipelineruns/${runId}/queryActivityruns`, {
      lastUpdatedAfter: '2000-01-01T00:00:00Z', lastUpdatedBefore: '2100-01-01T00:00:00Z', filters });
    return body.value;
  }
  return { store, runtime, runner, management, ok, storageAccount, putBlob, getBlob, grant, factory, child, startRun, waitRun, runPipeline, activityRuns,
    route: factoryName => ({ subscriptionId: sub, resourceGroupName: 'adf-tests', factoryName }) };
}

export const ref = (referenceName, type = 'DatasetReference', parameters) => ({ referenceName, type, ...(parameters ? { parameters } : {}) });
export const after = (activity, ...conditions) => ({ activity, dependencyConditions: conditions.length ? conditions : ['Succeeded'] });
