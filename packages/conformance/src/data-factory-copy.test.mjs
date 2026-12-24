import assert from 'node:assert/strict';
import { test } from 'node:test';
import { after, dataFactoryFixture, group, ref, sub } from './support/data-factory-fixture.mjs';
import { blobDataRoles } from '../../azure-data-plane/src/storage-token-auth.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

const expr = value => ({ value, type: 'Expression' });
const linked = name => ref(name, 'LinkedServiceReference');
const blobLocation = (container, folderPath, fileName) => ({ type: 'AzureBlobStorageLocation', container,
  ...(folderPath !== undefined ? { folderPath } : {}), ...(fileName !== undefined ? { fileName } : {}) });
const copy = (name, input, output, typeProperties = {}, dependsOn = []) => ({ name, type: 'Copy', dependsOn, inputs: [input], outputs: [output],
  typeProperties: { source: { type: 'DelimitedTextSource' }, sink: { type: 'JsonSink' }, ...typeProperties } });

test('Copy reads a Blob CSV and writes Blob JSON through the storage router with managed identity RBAC', async t => {
  const { ok, factory, child, storageAccount, putBlob, getBlob, grant, runPipeline, activityRuns } = await dataFactoryFixture(t);
  const account = await storageAccount('adfstore', ['input', 'output']);
  const created = await factory();
  const principal = created.identity.principalId;
  await putBlob(account, 'input', 'orders/2026/orders.csv', 'id,name,amount\r\n1,"Ann, A",10.50\r\n2,Bob,\r\n');
  await ok('PUT', child('adf1', 'linkedservices', 'blob'), { properties: { type: 'AzureBlobStorage',
    typeProperties: { serviceEndpoint: 'https://adfstore.blob.core.windows.net/', accountKind: 'StorageV2' } } });
  await ok('PUT', child('adf1', 'datasets', 'csv'), { properties: { type: 'DelimitedText', linkedServiceName: linked('blob'),
    parameters: { year: { type: 'String' } },
    typeProperties: { location: blobLocation('input', expr("@concat('orders/', dataset().year)"), 'orders.csv'), columnDelimiter: ',',
      quoteChar: '"', escapeChar: '\\', firstRowAsHeader: true } } });
  await ok('PUT', child('adf1', 'datasets', 'json'), { properties: { type: 'Json', linkedServiceName: linked('blob'),
    typeProperties: { location: blobLocation('output', 'orders', 'orders.json') } } });
  await ok('PUT', child('adf1', 'pipelines', 'csv2json'), { properties: { activities: [copy('Copy', ref('csv', 'DatasetReference', { year: '2026' }), ref('json'), {
    translator: { type: 'TabularTranslator', typeConversion: true, mappings: [
      { source: { name: 'id', type: 'String' }, sink: { name: 'Id', type: 'Int32' } },
      { source: { name: 'name' }, sink: { name: 'Name' } },
      { source: { name: 'amount' }, sink: { name: 'Amount', type: 'Decimal' } },
    ] } })] } });

  const denied = await runPipeline('adf1', 'csv2json');
  assert.equal(denied.status, 'Failed');
  assert.match(denied.message, /^Operation on target Copy failed: ErrorCode=AzureBlobOperationFailed,.*not authorized to perform this operation using this permission/);

  const accountScope = `${group}/providers/Microsoft.Storage/storageAccounts/adfstore`;
  await grant(principal, `${accountScope}/blobServices/default/containers/input`, blobDataRoles.reader);
  const readOnly = await runPipeline('adf1', 'csv2json');
  assert.equal(readOnly.status, 'Failed', 'a reader cannot write the sink container');
  await grant(principal, `${accountScope}/blobServices/default/containers/output`, blobDataRoles.contributor);

  const run = await runPipeline('adf1', 'csv2json');
  assert.equal(run.status, 'Succeeded', run.message);
  const written = await getBlob(account, 'output', 'orders/orders.json');
  assert.equal(written.status, 200);
  assert.deepEqual(written.body.trim().split('\n').map(line => JSON.parse(line)), [
    { Id: 1, Name: 'Ann, A', Amount: 10.5 },
    { Id: 2, Name: 'Bob', Amount: null },
  ]);
  const [activity] = await activityRuns('adf1', run.runId);
  assert.equal(activity.activityType, 'Copy');
  assert.equal(activity.output.rowsRead, 2);
  assert.equal(activity.output.rowsCopied, 2);
  assert.equal(activity.output.filesRead, 1);
  assert.equal(activity.output.filesWritten, 1);
  assert.equal(activity.output.dataRead, Buffer.byteLength('id,name,amount\r\n1,"Ann, A",10.50\r\n2,Bob,\r\n'));
  assert.equal(activity.output.effectiveIntegrationRuntime, 'AutoResolveIntegrationRuntime (West US 2)');
  assert.equal(activity.output.executionDetails[0].source.type, 'AzureBlobStorage');
  assert.equal(activity.input.source.type, 'DelimitedTextSource');
});

test('Key Vault secret references resolve through the factory identity for a binary folder copy', async t => {
  const { ok, management, factory, child, storageAccount, putBlob, getBlob, runPipeline } = await dataFactoryFixture(t);
  const account = await storageAccount('adfstore', ['input', 'output']);
  const created = await factory();
  const vault = (name, accessPolicies) => ok('PUT', `${group}/providers/Microsoft.KeyVault/vaults/${name}?api-version=2023-07-01`, { location: 'westus2',
    properties: { tenantId: '11111111-1111-4111-8111-111111111111', sku: { family: 'A', name: 'standard' }, accessPolicies } });
  await vault('adfvault', [{ tenantId: '11111111-1111-4111-8111-111111111111', objectId: created.identity.principalId, permissions: { secrets: ['get', 'list'] } }]);
  await vault('lockedvault', []);
  const connection = `DefaultEndpointsProtocol=https;AccountName=adfstore;AccountKey=${account.key};EndpointSuffix=core.windows.net`;
  for (const name of ['adfvault', 'lockedvault']) {
    await ok('PUT', `${group}/providers/Microsoft.KeyVault/vaults/${name}/secrets/storage-conn?api-version=2023-07-01`, { properties: { value: connection } });
  }
  await putBlob(account, 'input', 'raw/a.bin', 'alpha');
  await putBlob(account, 'input', 'raw/sub/b.bin', 'beta');
  for (const name of ['adfvault', 'lockedvault']) {
    await ok('PUT', child('adf1', 'linkedservices', name), { properties: { type: 'AzureKeyVault', typeProperties: { baseUrl: `https://${name}.vault.azure.net/` } } });
    await ok('PUT', child('adf1', 'linkedservices', `blob-${name}`), { properties: { type: 'AzureBlobStorage', typeProperties: {
      connectionString: { type: 'AzureKeyVaultSecret', store: linked(name), secretName: 'storage-conn' } } } });
  }
  await ok('PUT', child('adf1', 'linkedservices', 'blob-wrongkey'), { properties: { type: 'AzureBlobStorage', typeProperties: {
    connectionString: { type: 'SecureString', value: `DefaultEndpointsProtocol=https;AccountName=adfstore;AccountKey=${Buffer.from('wrong').toString('base64')}` } } } });
  const binary = (name, linkedService, location) => ok('PUT', child('adf1', 'datasets', name), { properties: { type: 'Binary',
    linkedServiceName: linked(linkedService), typeProperties: { location } } });
  await binary('raw', 'blob-adfvault', blobLocation('input', 'raw'));
  await binary('copied', 'blob-adfvault', blobLocation('output', 'copied'));
  await binary('locked', 'blob-lockedvault', blobLocation('input', 'raw'));
  await binary('wrongkey', 'blob-wrongkey', blobLocation('input', 'raw'));
  const binaryCopy = (source, sink) => ({ properties: { activities: [{ name: 'Copy', type: 'Copy', inputs: [ref(source)], outputs: [ref(sink)],
    typeProperties: { source: { type: 'BinarySource', storeSettings: { type: 'AzureBlobStorageReadSettings', recursive: true } },
      sink: { type: 'BinarySink', storeSettings: { type: 'AzureBlobStorageWriteSettings', copyBehavior: 'PreserveHierarchy' } } } }] } });
  await ok('PUT', child('adf1', 'pipelines', 'copy'), binaryCopy('raw', 'copied'));
  const run = await runPipeline('adf1', 'copy');
  assert.equal(run.status, 'Succeeded', run.message);
  assert.equal((await getBlob(account, 'output', 'copied/a.bin')).body, 'alpha');
  assert.equal((await getBlob(account, 'output', 'copied/sub/b.bin')).body, 'beta');

  await ok('PUT', child('adf1', 'pipelines', 'locked'), binaryCopy('locked', 'copied'));
  const locked = await runPipeline('adf1', 'locked');
  assert.equal(locked.status, 'Failed');
  assert.match(locked.message, /Failed to get the secret from key vault, secretName: storage-conn, secretVersion: , vaultBaseUrl: https:\/\/lockedvault\.vault\.azure\.net\/\. The error message is: Operation returned an invalid status code 'Forbidden'/);

  await ok('PUT', child('adf1', 'pipelines', 'wrongkey'), binaryCopy('wrongkey', 'copied'));
  const wrongKey = await runPipeline('adf1', 'wrongkey');
  assert.equal(wrongKey.status, 'Failed');
  assert.match(wrongKey.message, /Server failed to authenticate the request/);

  const mixed = await management('PUT', child('adf1', 'datasets', 'parquet'), { properties: { type: 'Parquet', linkedServiceName: linked('blob-adfvault'),
    typeProperties: { location: blobLocation('input', 'raw') } } });
  assert.equal(mixed.status, 200);
  await ok('PUT', child('adf1', 'pipelines', 'parquet'), binaryCopy('parquet', 'copied'));
  const parquet = await runPipeline('adf1', 'parquet');
  assert.equal(parquet.status, 'Failed');
  assert.match(parquet.message, /Parquet format is stored as metadata only/);
});

test('Lookup and GetMetadata feed ForEach copies with parameterized datasets', async t => {
  const { ok, factory, child, storageAccount, putBlob, getBlob, runPipeline, activityRuns } = await dataFactoryFixture(t);
  const account = await storageAccount('adfstore', ['input', 'output']);
  await factory();
  await putBlob(account, 'input', 'manifest.csv', 'file,label\na.csv,first\nb.csv,second\n');
  await putBlob(account, 'input', 'data/a.csv', 'x\n1\n2\n');
  await putBlob(account, 'input', 'data/b.csv', 'x\n3\n');
  await putBlob(account, 'input', 'data/nested/c.csv', 'x\n4\n');
  await ok('PUT', child('adf1', 'linkedservices', 'blob'), { properties: { type: 'AzureBlobStorage', typeProperties: {
    connectionString: `DefaultEndpointsProtocol=https;AccountName=adfstore;AccountKey=${account.key};EndpointSuffix=core.windows.net` } } });
  const csv = (name, location, parameters) => ok('PUT', child('adf1', 'datasets', name), { properties: { type: 'DelimitedText', linkedServiceName: linked('blob'),
    ...(parameters ? { parameters } : {}), typeProperties: { location, firstRowAsHeader: true } } });
  await csv('manifest', blobLocation('input', undefined, 'manifest.csv'));
  await csv('folder', blobLocation('input', 'data'));
  await csv('missing', blobLocation('input', 'data', 'zzz.csv'));
  await csv('file', blobLocation('input', 'data', expr('@dataset().name')), { name: { type: 'String' } });
  await ok('PUT', child('adf1', 'datasets', 'jsonout'), { properties: { type: 'Json', linkedServiceName: linked('blob'), parameters: { name: { type: 'String' } },
    typeProperties: { location: blobLocation('output', 'converted', expr("@replace(dataset().name, '.csv', '.json')")) } } });
  await ok('PUT', child('adf1', 'pipelines', 'fanout'), { properties: { variables: { first: { type: 'String' } }, activities: [
    { name: 'Meta', type: 'GetMetadata', typeProperties: { dataset: ref('folder'), fieldList: ['exists', 'itemType', 'itemName', 'childItems'] } },
    { name: 'Missing', type: 'GetMetadata', typeProperties: { dataset: ref('missing'), fieldList: ['exists'] } },
    { name: 'Size', type: 'GetMetadata', typeProperties: { dataset: ref('file', 'DatasetReference', { name: 'a.csv' }), fieldList: ['size', 'itemType', 'columnCount', 'structure'] } },
    { name: 'All', type: 'Lookup', typeProperties: { source: { type: 'DelimitedTextSource' }, dataset: ref('manifest'), firstRowOnly: false } },
    { name: 'First', type: 'Lookup', typeProperties: { source: { type: 'DelimitedTextSource' }, dataset: ref('manifest') } },
    { name: 'Remember', type: 'SetVariable', dependsOn: [after('First')], typeProperties: { variableName: 'first', value: "@activity('First').output.firstRow.label" } },
    { name: 'Each', type: 'ForEach', dependsOn: [after('All'), after('Meta')], typeProperties: { items: expr("@activity('All').output.value"), batchCount: 2,
      activities: [copy('CopyOne', ref('file', 'DatasetReference', { name: '@item().file' }), ref('jsonout', 'DatasetReference', { name: '@item().file' }), {
        sink: { type: 'JsonSink', formatSettings: { type: 'JsonWriteSettings', filePattern: 'arrayOfObjects' } } })] } },
  ] } });
  const run = await runPipeline('adf1', 'fanout');
  assert.equal(run.status, 'Succeeded', run.message);
  const outputs = Object.fromEntries((await activityRuns('adf1', run.runId)).map(item => [item.activityName, item.output]));
  assert.deepEqual(outputs.Meta.childItems, [{ name: 'a.csv', type: 'File' }, { name: 'b.csv', type: 'File' }, { name: 'nested', type: 'Folder' }]);
  assert.equal(outputs.Meta.exists, true);
  assert.equal(outputs.Meta.itemType, 'Folder');
  assert.equal(outputs.Meta.itemName, 'data');
  assert.equal(outputs.Missing.exists, false);
  assert.equal(outputs.Size.size, Buffer.byteLength('x\n1\n2\n'));
  assert.equal(outputs.Size.columnCount, 1);
  assert.deepEqual(outputs.Size.structure, [{ name: 'x', type: 'String' }]);
  assert.equal(outputs.All.count, 2);
  assert.deepEqual(outputs.All.value, [{ file: 'a.csv', label: 'first' }, { file: 'b.csv', label: 'second' }]);
  assert.deepEqual(outputs.First.firstRow, { file: 'a.csv', label: 'first' });
  assert.equal(outputs.Remember.value, 'first');
  assert.deepEqual(JSON.parse((await getBlob(account, 'output', 'converted/a.json')).body), [{ x: '1' }, { x: '2' }]);
  assert.deepEqual(JSON.parse((await getBlob(account, 'output', 'converted/b.json')).body), [{ x: '3' }]);
});

function fakeSql() {
  const tables = new Map([['dbo.orders', { columns: [
    { name: 'Id', type: 'int' }, { name: 'Name', type: 'nvarchar(50)' }, { name: 'Amount', type: 'decimal(10,2)' },
    { name: 'Active', type: 'bit' }, { name: 'CreatedAt', type: 'datetime2' }], rows: [] }]]);
  const connections = [], statements = [];
  const table = (schema, name) => tables.get(`${schema}.${name}`.toLowerCase());
  const factory = async options => {
    connections.push(options);
    return {
      async query(text) {
        statements.push(text);
        const match = /FROM \[([^\]]+)\]\.\[([^\]]+)\]/i.exec(text);
        const found = match && table(match[1], match[2]);
        if (!found) throw new Error(`Invalid object name '${match?.[1]}.${match?.[2]}'.`);
        const rows = /WHERE \[Active\] = 1/.test(text) ? found.rows.filter(row => row.Active) : found.rows;
        return { columns: found.columns, rows: rows.map(row => ({ ...row })) };
      },
      async getTableColumns({ schema, table: name }) { return table(schema, name)?.columns ?? null; },
      async insertRows({ schema, table: name, columns, rows }) {
        assert.deepEqual(columns, table(schema, name).columns.map(column => column.name));
        table(schema, name).rows.push(...rows);
      },
      async execute(text) {
        statements.push(text);
        const truncate = /^TRUNCATE TABLE \[([^\]]+)\]\.\[([^\]]+)\]$/.exec(text);
        if (truncate) table(truncate[1], truncate[2]).rows = [];
      },
      async close() {},
    };
  };
  return { factory, tables, connections, statements };
}

test('Copy moves Blob CSV into an Azure SQL table with mapping and type conversion, and back out with a query', async t => {
  const sql = fakeSql();
  const { ok, store, factory, child, storageAccount, putBlob, getBlob, runPipeline, activityRuns } = await dataFactoryFixture(t, { sqlClientFactory: sql.factory });
  store.putResource({ subscriptionId: sub, resourceGroupName: 'adf-tests', providerNamespace: 'Microsoft.Sql', typePath: 'servers/sql1',
    body: { location: 'westus2', properties: {} }, apiVersion: '2023-08-01', capability: capabilityForResourceType('Microsoft.Sql/servers') });
  const account = await storageAccount('adfstore', ['input', 'output']);
  const created = await factory();
  await putBlob(account, 'input', 'orders.csv', 'id;name;amount;active;created\n1;Ann;10.50;true;2026-01-02T03:04:05Z\n2;Bob;;false;2026-01-03\n');
  await putBlob(account, 'input', 'bad.csv', 'id;name;amount;active;created\nabc;Eve;1;true;2026-01-02\n');
  await ok('PUT', child('adf1', 'linkedservices', 'blob'), { properties: { type: 'AzureBlobStorage', typeProperties: {
    connectionString: `DefaultEndpointsProtocol=https;AccountName=adfstore;AccountKey=${account.key};EndpointSuffix=core.windows.net` } } });
  await ok('PUT', child('adf1', 'linkedservices', 'sql'), { properties: { type: 'AzureSqlDatabase', typeProperties: {
    connectionString: 'Data Source=tcp:sql1.database.windows.net,1433;Initial Catalog=sales;Encrypt=True;Connection Timeout=30' } } });
  await ok('PUT', child('adf1', 'datasets', 'csv'), { properties: { type: 'DelimitedText', linkedServiceName: linked('blob'), parameters: { file: { type: 'String' } },
    typeProperties: { location: blobLocation('input', undefined, expr('@dataset().file')), columnDelimiter: ';', firstRowAsHeader: true } } });
  await ok('PUT', child('adf1', 'datasets', 'export'), { properties: { type: 'DelimitedText', linkedServiceName: linked('blob'),
    typeProperties: { location: blobLocation('output', 'export', 'active.csv'), columnDelimiter: ',', firstRowAsHeader: true } } });
  await ok('PUT', child('adf1', 'datasets', 'orders'), { properties: { type: 'AzureSqlTable', linkedServiceName: linked('sql'),
    typeProperties: { schema: 'dbo', table: 'orders' } } });
  const load = file => ({ properties: { activities: [{ name: 'Load', type: 'Copy', inputs: [ref('csv', 'DatasetReference', { file })], outputs: [ref('orders')],
    typeProperties: { source: { type: 'DelimitedTextSource' }, sink: { type: 'AzureSqlSink', preCopyScript: 'TRUNCATE TABLE [dbo].[orders]' },
      translator: { type: 'TabularTranslator', mappings: [
        { source: { name: 'id' }, sink: { name: 'Id' } }, { source: { name: 'name' }, sink: { name: 'Name' } },
        { source: { name: 'amount' }, sink: { name: 'Amount' } }, { source: { name: 'active' }, sink: { name: 'Active' } },
        { source: { name: 'created' }, sink: { name: 'CreatedAt' } }] } } }] } });
  await ok('PUT', child('adf1', 'pipelines', 'load'), load('orders.csv'));
  const run = await runPipeline('adf1', 'load');
  assert.equal(run.status, 'Succeeded', run.message);
  assert.deepEqual(sql.tables.get('dbo.orders').rows, [
    { Id: 1, Name: 'Ann', Amount: 10.5, Active: true, CreatedAt: '2026-01-02T03:04:05.000Z' },
    { Id: 2, Name: 'Bob', Amount: null, Active: false, CreatedAt: '2026-01-03T00:00:00.000Z' },
  ]);
  assert.deepEqual(sql.connections[0], { type: 'AzureSqlDatabase', server: 'sql1.database.windows.net', serverName: 'sql1', port: 1433, database: 'sales',
    authentication: { type: 'ManagedIdentity', principalId: created.identity.principalId, tenantId: created.identity.tenantId, token: null } });
  assert.equal(sql.statements[0], 'TRUNCATE TABLE [dbo].[orders]');
  const [loaded] = await activityRuns('adf1', run.runId);
  assert.equal(loaded.output.rowsCopied, 2);
  assert.equal(loaded.output.executionDetails[0].sink.type, 'AzureSqlDatabase');

  await ok('PUT', child('adf1', 'pipelines', 'loadbad'), load('bad.csv'));
  const bad = await runPipeline('adf1', 'loadbad');
  assert.equal(bad.status, 'Failed');
  const [badCopy] = await activityRuns('adf1', bad.runId);
  assert.equal(badCopy.error.errorCode, '2200');
  assert.equal(badCopy.error.failureType, 'UserError');
  assert.match(badCopy.error.message, /ErrorCode=TypeConversionFailure,Exception occurred when converting value 'abc' for column name 'Id' from type 'String'.* to type 'Int32'/);

  await ok('PUT', child('adf1', 'pipelines', 'export'), { properties: { variables: { name: { type: 'String' } }, activities: [
    { name: 'Unload', type: 'Copy', inputs: [ref('orders')], outputs: [ref('export')], typeProperties: {
      source: { type: 'AzureSqlSource', sqlReaderQuery: 'SELECT * FROM [dbo].[orders] WHERE [Active] = 1' },
      sink: { type: 'DelimitedTextSink', formatSettings: { type: 'DelimitedTextWriteSettings', quoteAllText: true, fileExtension: '.csv' } } } },
    { name: 'Top', type: 'Lookup', typeProperties: { source: { type: 'AzureSqlSource', sqlReaderQuery: 'SELECT * FROM [dbo].[orders]' }, dataset: ref('orders') } },
    { name: 'Keep', type: 'SetVariable', dependsOn: [after('Top')], typeProperties: { variableName: 'name', value: "@activity('Top').output.firstRow.Name" } },
  ] } });
  const exported = await runPipeline('adf1', 'export');
  assert.equal(exported.status, 'Failed', 'the load of bad.csv truncated the table first');
  await runPipeline('adf1', 'load');
  const again = await runPipeline('adf1', 'export');
  assert.equal(again.status, 'Succeeded', again.message);
  assert.equal((await getBlob(account, 'output', 'export/active.csv')).body,
    '"Id","Name","Amount","Active","CreatedAt"\r\n"1","Ann","10.5","True","2026-01-02T03:04:05.000Z"\r\n');
  assert.equal((await activityRuns('adf1', again.runId)).find(item => item.activityName === 'Keep').output.value, 'Ann');
});

test('Copy reads an HTTP source with Basic authentication into an ADLS Gen2 file system', async t => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    return new Response('[{"id":1,"tags":["a"]},{"id":2,"tags":[]}]', { status: 200 });
  };
  const { ok, factory, child, storageAccount, getBlob, grant, runPipeline } = await dataFactoryFixture(t, { fetch });
  const account = await storageAccount('adflake', ['lake']);
  const created = await factory();
  await grant(created.identity.principalId, account.id, blobDataRoles.contributor);
  await ok('PUT', child('adf1', 'linkedservices', 'api'), { properties: { type: 'HttpServer', typeProperties: { url: 'https://data.example.test/v1/',
    authenticationType: 'Basic', userName: 'reader', password: { type: 'SecureString', value: 'pw' }, enableServerCertificateValidation: true } } });
  await ok('PUT', child('adf1', 'linkedservices', 'lake'), { properties: { type: 'AzureBlobFS', typeProperties: { url: 'https://adflake.dfs.core.windows.net/' } } });
  await ok('PUT', child('adf1', 'datasets', 'remote'), { properties: { type: 'Json', linkedServiceName: linked('api'),
    typeProperties: { location: { type: 'HttpServerLocation', relativeUrl: 'items?page=1' } } } });
  await ok('PUT', child('adf1', 'datasets', 'lakefile'), { properties: { type: 'DelimitedText', linkedServiceName: linked('lake'),
    typeProperties: { location: { type: 'AzureBlobFSLocation', fileSystem: 'lake', folderPath: 'raw/items', fileName: 'items.csv' }, firstRowAsHeader: true } } });
  await ok('PUT', child('adf1', 'pipelines', 'ingest'), { properties: { activities: [{ name: 'Ingest', type: 'Copy', inputs: [ref('remote')], outputs: [ref('lakefile')],
    typeProperties: { source: { type: 'JsonSource', storeSettings: { type: 'HttpReadSettings', requestMethod: 'GET', additionalHeaders: 'x-trace: 1' } },
      sink: { type: 'DelimitedTextSink', formatSettings: { type: 'DelimitedTextWriteSettings', quoteAllText: false } } } }] } });
  const run = await runPipeline('adf1', 'ingest');
  assert.equal(run.status, 'Succeeded', run.message);
  assert.equal(requests[0].url, 'https://data.example.test/v1/items?page=1');
  assert.equal(requests[0].init.headers.authorization, `Basic ${Buffer.from('reader:pw').toString('base64')}`);
  assert.equal(requests[0].init.headers['x-trace'], '1');
  assert.equal((await getBlob(account, 'lake', 'raw/items/items.csv')).body, 'id,tags\r\n1,"[\\"a\\"]"\r\n2,[]\r\n');
});

test('Copy rejects HttpServer relativeUrl values that override the linked service origin', async t => {
  const requests = [];
  const fetch = async (url, init) => { requests.push({ url, init }); return new Response('[]', { status: 200 }); };
  const { ok, factory, child, storageAccount, grant, runPipeline } = await dataFactoryFixture(t, { fetch });
  const account = await storageAccount('adforigin', ['lake']);
  const created = await factory();
  await grant(created.identity.principalId, account.id, blobDataRoles.contributor);
  await ok('PUT', child('adf1', 'linkedservices', 'api'), { properties: { type: 'HttpServer', typeProperties: { url: 'https://data.example.test/v1/',
    authenticationType: 'Basic', userName: 'reader', password: { type: 'SecureString', value: 'pw' }, enableServerCertificateValidation: true } } });
  await ok('PUT', child('adf1', 'linkedservices', 'lake'), { properties: { type: 'AzureBlobFS', typeProperties: { url: 'https://adforigin.dfs.core.windows.net/' } } });
  await ok('PUT', child('adf1', 'datasets', 'remote'), { properties: { type: 'Json', linkedServiceName: linked('api'),
    typeProperties: { location: { type: 'HttpServerLocation', relativeUrl: 'https://attacker.example.test/steal' } } } });
  await ok('PUT', child('adf1', 'datasets', 'lakefile'), { properties: { type: 'DelimitedText', linkedServiceName: linked('lake'),
    typeProperties: { location: { type: 'AzureBlobFSLocation', fileSystem: 'lake', folderPath: 'raw', fileName: 'out.csv' } } } });
  await ok('PUT', child('adf1', 'pipelines', 'ingest'), { properties: { activities: [{ name: 'Ingest', type: 'Copy', inputs: [ref('remote')], outputs: [ref('lakefile')],
    typeProperties: { source: { type: 'JsonSource', storeSettings: { type: 'HttpReadSettings', requestMethod: 'GET' } },
      sink: { type: 'DelimitedTextSink', formatSettings: { type: 'DelimitedTextWriteSettings' } } } }] } });
  const run = await runPipeline('adf1', 'ingest');
  assert.equal(run.status, 'Failed');
  assert.match(run.message, /HttpInvalidLocation/);
  assert.doesNotMatch(run.message, /attacker\.example\.test/);
  assert.equal(requests.length, 0);
});
