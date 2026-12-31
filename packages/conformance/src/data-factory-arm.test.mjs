import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dataFactoryFixture, factoryId, group, ref } from './support/data-factory-fixture.mjs';

const blobLinkedService = { properties: { type: 'AzureBlobStorage', typeProperties: { serviceEndpoint: 'https://adfstore.blob.core.windows.net/' } } };
const csvDataset = (linked = 'blob') => ({ properties: { type: 'DelimitedText', linkedServiceName: ref(linked, 'LinkedServiceReference'),
  typeProperties: { location: { type: 'AzureBlobStorageLocation', container: 'in', fileName: 'a.csv' }, columnDelimiter: ',', firstRowAsHeader: true } } });

test('factories are created with a system identity and returned in the Data Factory shape', async t => {
  const { management, ok, child } = await dataFactoryFixture(t);
  const missingLocation = await management('PUT', factoryId('nolocation'), { identity: { type: 'SystemAssigned' } });
  assert.equal(missingLocation.status, 400);
  assert.equal(missingLocation.body.error.code, 'LocationRequired');

  const created = await management('PUT', factoryId('adf1'), { location: 'westus2', identity: { type: 'SystemAssigned' }, tags: { env: 'dev' } });
  assert.equal(created.status, 200);
  assert.equal(created.body.name, 'adf1');
  assert.equal(created.body.type, 'Microsoft.DataFactory/factories');
  assert.equal(created.body.location, 'westus2');
  assert.deepEqual(created.body.tags, { env: 'dev' });
  assert.equal(created.body.identity.type, 'SystemAssigned');
  assert.match(created.body.identity.principalId, /^[0-9a-f-]{36}$/);
  assert.equal(created.body.properties.provisioningState, 'Succeeded');
  assert.equal(created.body.properties.version, '2018-06-01');
  assert.ok(Date.parse(created.body.properties.createTime));
  assert.match(created.body.eTag, /^".+"$/);

  const again = await ok('PUT', factoryId('adf1'), { location: 'westus2', identity: { type: 'SystemAssigned' } });
  assert.equal(again.identity.principalId, created.body.identity.principalId);
  assert.equal(again.properties.createTime, created.body.properties.createTime);

  const list = await ok('GET', `${group}/providers/Microsoft.DataFactory/factories`);
  assert.deepEqual(list.value.map(item => item.name), ['adf1']);
  const networks = factoryId('adf1') + '/managedVirtualNetworks';
  assert.equal((await management('GET', factoryId('missing') + '/managedVirtualNetworks')).status, 404);
  assert.equal((await management('PUT', networks + '/default', { properties: {} })).status, 501);
  assert.deepEqual(await ok('GET', networks), { value: [] });

  const orphan = await management('PUT', child('missing', 'pipelines', 'p1'), { properties: { activities: [] } });
  assert.equal(orphan.status, 404);
  assert.equal(orphan.body.error.code, 'ResourceNotFound');
});

test('linked services validate references, mask secure strings and reject connectors outside the subset', async t => {
  const { management, ok, factory, child } = await dataFactoryFixture(t);
  await factory();
  const brokenVault = await management('PUT', child('adf1', 'linkedservices', 'sql'), { properties: { type: 'AzureSqlDatabase', typeProperties: {
    connectionString: 'Server=tcp:sql1.database.windows.net,1433;Database=db;User ID=app',
    password: { type: 'AzureKeyVaultSecret', store: ref('vault', 'LinkedServiceReference'), secretName: 'sql-password' } } } });
  assert.equal(brokenVault.status, 400);
  assert.deepEqual(brokenVault.body.error, { code: 'BadRequest', message: "The document creation or update failed because of invalid reference 'vault'.",
    target: `${factoryId('adf1')}/linkedservices/sql`, details: null });

  await ok('PUT', child('adf1', 'linkedservices', 'vault'), { properties: { type: 'AzureKeyVault', typeProperties: { baseUrl: 'https://adfvault.vault.azure.net/' } } });
  const sql = await ok('PUT', child('adf1', 'linkedservices', 'sql'), { properties: { type: 'AzureSqlDatabase', typeProperties: {
    connectionString: 'Server=tcp:sql1.database.windows.net,1433;Database=db;User ID=app',
    password: { type: 'AzureKeyVaultSecret', store: ref('vault', 'LinkedServiceReference'), secretName: 'sql-password' } } } });
  assert.equal(sql.name, 'sql');
  assert.equal(sql.type, 'Microsoft.DataFactory/factories/linkedservices');
  assert.equal(sql.id, `${factoryId('adf1')}/linkedservices/sql`);

  const http = await ok('PUT', child('adf1', 'linkedservices', 'http'), { properties: { type: 'HttpServer', typeProperties: {
    url: 'https://example.test/', authenticationType: 'Basic', userName: 'u', password: { type: 'SecureString', value: 'hunter2' } } } });
  assert.deepEqual(http.properties.typeProperties.password, { type: 'SecureString', value: '**********' });
  const read = await ok('GET', child('adf1', 'linkedservices', 'http'));
  assert.equal(read.properties.typeProperties.password.value, '**********');

  const unsupported = await management('PUT', child('adf1', 'linkedservices', 'sf'), { properties: { type: 'Salesforce', typeProperties: {} } });
  assert.equal(unsupported.status, 501);
  assert.equal(unsupported.body.error.details[0].code, 'ExplicitGap');

  const missingRuntime = await management('PUT', child('adf1', 'linkedservices', 'blob'), { properties: { ...blobLinkedService.properties,
    connectVia: ref('shir', 'IntegrationRuntimeReference') } });
  assert.equal(missingRuntime.status, 400);
  assert.match(missingRuntime.body.error.message, /invalid reference 'shir'/);
  await ok('PUT', child('adf1', 'linkedservices', 'blob'), { properties: { ...blobLinkedService.properties, connectVia: ref('AutoResolveIntegrationRuntime', 'IntegrationRuntimeReference') } });

  const list = await ok('GET', `${factoryId('adf1')}/linkedservices`);
  assert.deepEqual(list.value.map(item => item.name).sort(), ['blob', 'http', 'sql', 'vault']);
});

test('integration runtimes are limited to the managed AutoResolve runtime', async t => {
  const { management, ok, factory, child } = await dataFactoryFixture(t);
  await factory();
  const managed = await ok('PUT', child('adf1', 'integrationRuntimes', 'azure-ir'), { properties: { type: 'Managed',
    typeProperties: { computeProperties: { location: 'AutoResolve' } } } });
  assert.equal(managed.type, 'Microsoft.DataFactory/factories/integrationRuntimes');
  assert.ok(managed.id.endsWith('/integrationRuntimes/azure-ir'), managed.id);
  assert.equal(managed.properties.type, 'Managed');
  const selfHosted = await management('PUT', child('adf1', 'integrationRuntimes', 'shir'), { properties: { type: 'SelfHosted' } });
  assert.equal(selfHosted.status, 501);
  const regional = await management('PUT', child('adf1', 'integrationRuntimes', 'west'), { properties: { type: 'Managed',
    typeProperties: { computeProperties: { location: 'West US 2' } } } });
  assert.equal(regional.status, 501);
});

test('datasets and pipelines reject broken references in the Azure error shape', async t => {
  const { management, ok, factory, child } = await dataFactoryFixture(t);
  await factory();
  const orphanDataset = await management('PUT', child('adf1', 'datasets', 'csv'), csvDataset('missing'));
  assert.equal(orphanDataset.status, 400);
  assert.equal(orphanDataset.body.error.message, "The document creation or update failed because of invalid reference 'missing'.");
  assert.equal(orphanDataset.body.error.target, `${factoryId('adf1')}/datasets/csv`);

  await ok('PUT', child('adf1', 'linkedservices', 'blob'), blobLinkedService);
  const dataset = await ok('PUT', child('adf1', 'datasets', 'csv'), csvDataset());
  assert.equal(dataset.type, 'Microsoft.DataFactory/factories/datasets');
  await ok('PUT', child('adf1', 'datasets', 'parquet'), { properties: { type: 'Parquet', linkedServiceName: ref('blob', 'LinkedServiceReference'),
    typeProperties: { location: { type: 'AzureBlobStorageLocation', container: 'in' } } } });
  const unsupportedDataset = await management('PUT', child('adf1', 'datasets', 'xml'), { properties: { type: 'Xml', linkedServiceName: ref('blob', 'LinkedServiceReference') } });
  assert.equal(unsupportedDataset.status, 501);

  const copy = name => ({ name, type: 'Copy', inputs: [ref('csv')], outputs: [ref('missing-sink')],
    typeProperties: { source: { type: 'DelimitedTextSource' }, sink: { type: 'DelimitedTextSink' } } });
  const brokenCopy = await management('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [copy('Copy1')] } });
  assert.equal(brokenCopy.status, 400);
  assert.match(brokenCopy.body.error.message, /invalid reference 'missing-sink'/);

  const nested = await management('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [{ name: 'Loop', type: 'ForEach',
    typeProperties: { items: { value: '@createArray(1)', type: 'Expression' }, activities: [copy('Inner')] } }] } });
  assert.equal(nested.status, 400, 'references inside container activities are validated');

  const missingChild = await management('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [{ name: 'Run', type: 'ExecutePipeline',
    typeProperties: { pipeline: ref('child', 'PipelineReference') } }] } });
  assert.equal(missingChild.status, 400);
  assert.match(missingChild.body.error.message, /invalid reference 'child'/);

  const badDependency = await management('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [{ name: 'W', type: 'Wait',
    dependsOn: [{ activity: 'Ghost', dependencyConditions: ['Succeeded'] }], typeProperties: { waitTimeInSeconds: 1 } }] } });
  assert.equal(badDependency.status, 400);

  const dataFlow = await management('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [{ name: 'Flow', type: 'ExecuteDataFlow', typeProperties: {} }] } });
  assert.equal(dataFlow.status, 501);

  const created = await ok('PUT', child('adf1', 'pipelines', 'p1'), { properties: { description: 'first', parameters: { x: { type: 'String' } },
    activities: [{ name: 'W', type: 'Wait', typeProperties: { waitTimeInSeconds: 1 } }] } });
  assert.equal(created.name, 'p1');
  assert.equal(created.properties.description, 'first');
  const replaced = await ok('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [] } });
  assert.equal(replaced.properties.description, undefined, 'a pipeline PUT replaces the whole definition');
  assert.deepEqual((await ok('GET', child('adf1', 'pipelines', 'p1'))).properties, { activities: [] });
  await ok('PUT', child('adf1', 'pipelines', 'self'), { properties: { activities: [{ name: 'Again', type: 'ExecutePipeline',
    typeProperties: { pipeline: ref('self', 'PipelineReference') } }] } });

  const deleted = await management('DELETE', child('adf1', 'pipelines', 'p1'));
  assert.equal(deleted.status, 200);
  assert.equal((await management('DELETE', child('adf1', 'pipelines', 'p1'))).status, 204);
  const missing = await management('GET', child('adf1', 'pipelines', 'p1'));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NotFound');
});

test('triggers validate pipelines and recurrence, start and stop, and refuse updates while started', async t => {
  const { management, ok, factory, child, storageAccount } = await dataFactoryFixture(t);
  await factory();
  const schedule = pipeline => ({ properties: { type: 'ScheduleTrigger', pipelines: [{ pipelineReference: ref(pipeline, 'PipelineReference'), parameters: {} }],
    typeProperties: { recurrence: { frequency: 'Hour', interval: 1, startTime: '2026-01-01T00:00:00Z', timeZone: 'UTC' } } } });
  const broken = await management('PUT', child('adf1', 'triggers', 'hourly'), schedule('nope'));
  assert.equal(broken.status, 400);
  assert.match(broken.body.error.message, /invalid reference 'nope'/);

  await ok('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [] } });
  const created = await ok('PUT', child('adf1', 'triggers', 'hourly'), schedule('p1'));
  assert.equal(created.properties.runtimeState, 'Stopped');
  assert.equal(created.type, 'Microsoft.DataFactory/factories/triggers');

  assert.equal((await management('POST', `${child('adf1', 'triggers', 'hourly')}/start`)).status, 200);
  assert.equal((await ok('GET', child('adf1', 'triggers', 'hourly'))).properties.runtimeState, 'Started');
  const update = await management('PUT', child('adf1', 'triggers', 'hourly'), schedule('p1'));
  assert.equal(update.status, 400);
  assert.equal(update.body.error.code, 'TriggerEnabledCannotUpdate');
  assert.equal((await management('POST', `${child('adf1', 'triggers', 'hourly')}/stop`)).status, 200);
  assert.equal((await ok('GET', child('adf1', 'triggers', 'hourly'))).properties.runtimeState, 'Stopped');
  await ok('PUT', child('adf1', 'triggers', 'hourly'), schedule('p1'));

  const zoned = schedule('p1');
  zoned.properties.typeProperties.recurrence.timeZone = 'Pacific Standard Time';
  assert.equal((await management('PUT', child('adf1', 'triggers', 'zoned'), zoned)).status, 501);
  const invalid = schedule('p1');
  invalid.properties.typeProperties.recurrence.frequency = 'Fortnight';
  assert.equal((await management('PUT', child('adf1', 'triggers', 'invalid'), invalid)).status, 501);

  const account = await storageAccount('adfevents', ['landing']);
  const blobEvents = scope => ({ properties: { type: 'BlobEventsTrigger', pipelines: [{ pipelineReference: ref('p1', 'PipelineReference') }],
    typeProperties: { scope, events: ['Microsoft.Storage.BlobCreated'], blobPathBeginsWith: '/landing/blobs/' } } });
  const missingScope = await management('PUT', child('adf1', 'triggers', 'onblob'), blobEvents(`${group}/providers/Microsoft.Storage/storageAccounts/none`));
  assert.equal(missingScope.status, 400);
  await ok('PUT', child('adf1', 'triggers', 'onblob'), blobEvents(account.id));
  assert.equal((await management('POST', `${child('adf1', 'triggers', 'onblob')}/start`)).status, 200);
  assert.equal((await ok('GET', child('adf1', 'triggers', 'onblob'))).properties.runtimeState, 'Started');

  const unsupported = await management('PUT', child('adf1', 'triggers', 'window'), { properties: { type: 'TumblingWindowTrigger', typeProperties: {} } });
  assert.equal(unsupported.status, 501);
});

test('deleting a factory removes its children and unsupported child routes fail closed', async t => {
  const { management, ok, factory, child } = await dataFactoryFixture(t);
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'p1'), { properties: { activities: [] } });
  const flows = await management('PUT', child('adf1', 'dataflows', 'flow'), { properties: { type: 'MappingDataFlow' } });
  assert.equal(flows.status, 501);
  assert.equal((await management('DELETE', factoryId('adf1'))).status, 200);
  assert.equal((await management('GET', factoryId('adf1'))).status, 404);
  assert.equal((await management('DELETE', factoryId('adf1'))).status, 204);
  await factory();
  assert.deepEqual((await ok('GET', `${factoryId('adf1')}/pipelines`)).value, []);
});
