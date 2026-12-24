import test from 'node:test';
import assert from 'node:assert/strict';
import { b64, workspaceFixture } from './support/databricks-fixture.mjs';

test('Workspace API authenticates personal access tokens and manages them per user', async t => {
  const { call, api, pat, host } = await workspaceFixture(t);
  const anonymous = await call('GET', '/api/2.0/token/list');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error_code, '401');
  const forged = await call('GET', '/api/2.0/token/list', { token: 'dapi0000000000000000000000000000000' });
  assert.equal(forged.status, 403);
  assert.equal(forged.body.message, 'Invalid access token.');
  const unknownHost = await call('GET', '/api/2.0/token/list', { token: pat, hostHeader: 'adb-1.1.azuredatabricks.net' });
  assert.equal(unknownHost.status, 404);

  const created = await api('POST', '/api/2.0/token/create', { comment: 'ci', lifetime_seconds: 3600 });
  assert.equal(created.status, 200);
  assert.match(created.body.token_value, /^dapi[0-9a-f]{32}$/);
  assert.equal(created.body.token_info.comment, 'ci');
  assert.equal(created.body.token_info.expiry_time - created.body.token_info.creation_time, 3600000);
  const second = created.body.token_value;
  const listed = await call('GET', '/api/2.0/token/list', { token: second });
  assert.deepEqual(listed.body.token_infos.map(info => info.comment).sort(), ['bootstrap', 'ci']);
  assert.equal((await api('POST', '/api/2.0/token/delete', { token_id: created.body.token_info.token_id })).status, 200);
  assert.equal((await call('GET', '/api/2.0/token/list', { token: second })).status, 403);
  const missing = await api('POST', '/api/2.0/token/delete', { token_id: created.body.token_info.token_id });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error_code, 'RESOURCE_DOES_NOT_EXIST');
  const me = await api('GET', '/api/2.0/preview/scim/v2/Me');
  assert.equal(me.body.userName, 'dev@example.com');
  assert.ok(host.endsWith('.azuredatabricks.net'));
});

test('Personal access tokens expire on the injected clock', async t => {
  let time = Date.UTC(2026, 10, 29, 9, 0, 0);
  const { api, call } = await workspaceFixture(t, { now: () => time });
  const created = await api('POST', '/api/2.0/token/create', { lifetime_seconds: 60 });
  assert.equal((await call('GET', '/api/2.0/token/list', { token: created.body.token_value })).status, 200);
  time += 60000;
  assert.equal((await call('GET', '/api/2.0/token/list', { token: created.body.token_value })).status, 403);
});

test('Entra tokens need the AzureDatabricks audience and a workspace role', async t => {
  const { call, entraToken, grant } = await workspaceFixture(t);
  const token = await entraToken();
  const noRole = await call('GET', '/api/2.0/token/list', { token });
  assert.equal(noRole.status, 403);
  assert.equal(noRole.body.error_code, 'PERMISSION_DENIED');
  grant();
  const listed = await call('GET', '/api/2.0/token/list', { token });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal((await call('GET', '/api/2.0/token/list', { token: await entraToken({ audience: 'https://management.azure.com/' }) })).status, 403);
  const created = await call('POST', '/api/2.0/token/create', { token, body: { comment: 'from entra' } });
  assert.equal(created.status, 200);
  const home = await call('GET', '/api/2.0/workspace/list?path=/Users', { token: created.body.token_value });
  assert.ok(home.body.objects.some(item => item.path === '/Users/44444444-4444-4444-8444-444444444444'));
});

test('Clusters move through PENDING, RUNNING, RESTARTING and TERMINATED on the injected clock', async t => {
  let time = Date.UTC(2026, 10, 29, 9, 0, 0);
  const { api } = await workspaceFixture(t, { now: () => time, clusterStartupMs: 60000 });
  const invalid = await api('POST', '/api/2.0/clusters/create', { cluster_name: 'etl', node_type_id: 'Standard_DS3_v2' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error_code, 'INVALID_PARAMETER_VALUE');
  assert.equal((await api('POST', '/api/2.0/clusters/create', { spark_version: '15.4.x-scala2.12', node_type_id: 'Standard_DS3_v2', autotermination_minutes: 5 })).status, 400);

  const created = await api('POST', '/api/2.0/clusters/create', { cluster_name: 'etl', spark_version: '15.4.x-scala2.12',
    node_type_id: 'Standard_DS3_v2', num_workers: 2, autotermination_minutes: 30 });
  assert.equal(created.status, 200);
  const id = created.body.cluster_id;
  assert.match(id, /^1129-090000-[a-z0-9]{8}$/);
  const get = async () => (await api('GET', `/api/2.0/clusters/get?cluster_id=${id}`)).body;
  assert.equal((await get()).state, 'PENDING');
  assert.equal((await api('POST', '/api/2.0/clusters/start', { cluster_id: id })).body.error_code, 'INVALID_STATE');
  time += 60000;
  const running = await get();
  assert.equal(running.state, 'RUNNING');
  assert.equal(running.creator_user_name, 'dev@example.com');
  assert.equal(running.default_tags.ClusterId, id);

  assert.equal((await api('POST', '/api/2.1/clusters/restart', { cluster_id: id })).status, 200);
  assert.equal((await get()).state, 'RESTARTING');
  time += 60000;
  assert.equal((await get()).state, 'RUNNING');

  time += 30 * 60000;
  const idle = await get();
  assert.equal(idle.state, 'TERMINATED');
  assert.equal(idle.termination_reason.code, 'INACTIVITY');
  assert.equal((await api('POST', '/api/2.0/clusters/restart', { cluster_id: id })).body.message, `Cluster ${id} is in unexpected state Terminated.`);

  assert.equal((await api('POST', '/api/2.0/clusters/start', { cluster_id: id })).status, 200);
  assert.equal((await get()).state, 'PENDING');
  assert.equal((await api('POST', '/api/2.0/clusters/delete', { cluster_id: id })).status, 200);
  const terminated = await get();
  assert.equal(terminated.state, 'TERMINATED');
  assert.equal(terminated.termination_reason.code, 'USER_REQUEST');
  assert.equal((await api('GET', '/api/2.0/clusters/list')).body.clusters.length, 1);
  assert.equal((await api('POST', '/api/2.0/clusters/permanent-delete', { cluster_id: id })).status, 200);
  const gone = await api('GET', `/api/2.0/clusters/get?cluster_id=${id}`);
  assert.equal(gone.status, 400);
  assert.equal(gone.body.message, `Cluster ${id} does not exist`);
  assert.deepEqual((await api('GET', '/api/2.0/clusters/list')).body, {});
});

test('DBFS put, streaming upload, read, list, mkdirs, move and delete round trip', async t => {
  const { api } = await workspaceFixture(t);
  assert.equal((await api('POST', '/api/2.0/dbfs/put', { path: 'dbfs:/jobs/etl/main.py', contents: b64('print("hi")\n') })).status, 200);
  const again = await api('POST', '/api/2.0/dbfs/put', { path: '/jobs/etl/main.py', contents: b64('x') });
  assert.equal(again.body.error_code, 'RESOURCE_ALREADY_EXISTS');
  assert.equal((await api('POST', '/api/2.0/dbfs/put', { path: '/jobs/etl/main.py', contents: b64('print("hello")\n'), overwrite: true })).status, 200);
  const read = await api('GET', '/api/2.0/dbfs/read?path=dbfs:/jobs/etl/main.py&offset=7&length=5');
  assert.deepEqual(read.body, { bytes_read: 5, data: b64('hello') });
  assert.equal((await api('GET', '/api/2.0/dbfs/read?path=/jobs/etl/main.py&length=2000000')).body.error_code, 'MAX_READ_SIZE_EXCEEDED');
  assert.equal((await api('POST', '/api/2.0/dbfs/put', { path: '/big', contents: Buffer.alloc(1024 * 1024 + 1).toString('base64') })).body.error_code, 'MAX_BLOCK_SIZE_EXCEEDED');

  const { body: { handle } } = await api('POST', '/api/2.0/dbfs/create', { path: '/data/parts.csv' });
  await api('POST', '/api/2.0/dbfs/add-block', { handle, data: b64('a,b\n') });
  await api('POST', '/api/2.0/dbfs/add-block', { handle, data: b64('1,2\n') });
  assert.equal((await api('POST', '/api/2.0/dbfs/close', { handle })).status, 200);
  const status = await api('GET', '/api/2.0/dbfs/get-status?path=/data/parts.csv');
  assert.equal(status.body.file_size, 8);
  assert.equal(status.body.is_dir, false);

  assert.equal((await api('POST', '/api/2.0/dbfs/mkdirs', { path: '/data/empty/nested' })).status, 200);
  const listed = await api('GET', '/api/2.0/dbfs/list?path=/data');
  assert.deepEqual(listed.body.files.map(file => [file.path, file.is_dir]), [['/data/empty', true], ['/data/parts.csv', false]]);
  assert.equal((await api('POST', '/api/2.0/dbfs/mkdirs', { path: '/data/parts.csv' })).body.error_code, 'RESOURCE_ALREADY_EXISTS');

  assert.equal((await api('POST', '/api/2.0/dbfs/move', { source_path: '/data', destination_path: '/archive/2026' })).status, 200);
  assert.equal((await api('GET', '/api/2.0/dbfs/read?path=/archive/2026/parts.csv')).body.data, b64('a,b\n1,2\n'));
  assert.equal((await api('GET', '/api/2.0/dbfs/list?path=/data')).status, 404);
  const notEmpty = await api('POST', '/api/2.0/dbfs/delete', { path: '/archive' });
  assert.equal(notEmpty.body.error_code, 'IO_ERROR');
  assert.equal((await api('POST', '/api/2.0/dbfs/delete', { path: '/archive', recursive: true })).status, 200);
  const missing = await api('GET', '/api/2.0/dbfs/get-status?path=/archive/2026/parts.csv');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error_code, 'RESOURCE_DOES_NOT_EXIST');
  assert.equal((await api('POST', '/api/2.0/dbfs/put', { path: 'relative.txt', contents: '' })).body.error_code, 'INVALID_PARAMETER_VALUE');
});

test('DBFS refuses to move the root and keeps it listable', async t => {
  const { api } = await workspaceFixture(t);
  assert.equal((await api('POST', '/api/2.0/dbfs/put', { path: '/data/a.txt', contents: b64('hi') })).status, 200);
  for (const source_path of ['/', 'dbfs:/']) {
    const moved = await api('POST', '/api/2.0/dbfs/move', { source_path, destination_path: '/elsewhere' });
    assert.equal(moved.status, 400, source_path);
    assert.equal(moved.body.error_code, 'INVALID_PARAMETER_VALUE', source_path);
  }
  const root = await api('GET', '/api/2.0/dbfs/list?path=/');
  assert.equal(root.status, 200);
  assert.deepEqual(root.body.files.map(file => file.path), ['/data']);
  assert.equal((await api('GET', '/api/2.0/dbfs/get-status?path=/elsewhere')).status, 404);
});

test('Workspace notebooks import, export, list, mkdirs and delete round trip', async t => {
  const { api, call, pat } = await workspaceFixture(t);
  const notebook = 'print(1)\n\n# COMMAND ----------\n\nprint(2)\n';
  const orphan = await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/etl/nb', format: 'SOURCE', language: 'PYTHON', content: b64(notebook) });
  assert.equal(orphan.status, 404);
  assert.equal((await api('POST', '/api/2.0/workspace/mkdirs', { path: '/Workspace/Users/dev@example.com/etl' })).status, 200);
  assert.equal((await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/etl/nb', format: 'SOURCE', language: 'PYTHON', content: b64(notebook) })).status, 200);
  const duplicate = await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/etl/nb', format: 'SOURCE', language: 'PYTHON', content: b64(notebook) });
  assert.equal(duplicate.body.error_code, 'RESOURCE_ALREADY_EXISTS');
  assert.equal((await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/etl/nb', format: 'SOURCE', content: b64(notebook), overwrite: true })).body.error_code, 'INVALID_PARAMETER_VALUE');

  const exported = await api('GET', '/api/2.0/workspace/export?path=/Users/dev@example.com/etl/nb&format=SOURCE');
  assert.equal(exported.body.file_type, 'py');
  assert.equal(Buffer.from(exported.body.content, 'base64').toString(), `# Databricks notebook source\n${notebook}`);
  const direct = await call('GET', '/api/2.0/workspace/export?path=/Users/dev@example.com/etl/nb&direct_download=true', { token: pat, raw: true });
  assert.equal(direct.body.toString(), `# Databricks notebook source\n${notebook}`);

  assert.equal((await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/etl/report.sql', format: 'AUTO', content: b64(`-- Databricks notebook source\nSELECT 1\n`) })).status, 200);
  assert.equal((await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/etl/helpers.py', format: 'AUTO', content: b64('def f():\n    return 1\n') })).status, 200);
  const listed = await api('GET', '/api/2.0/workspace/list?path=/Users/dev@example.com/etl');
  assert.deepEqual(listed.body.objects.map(item => [item.path, item.object_type, item.language]), [
    ['/Users/dev@example.com/etl/helpers.py', 'FILE', undefined],
    ['/Users/dev@example.com/etl/nb', 'NOTEBOOK', 'PYTHON'],
    ['/Users/dev@example.com/etl/report', 'NOTEBOOK', 'SQL'],
  ]);
  assert.equal((await api('GET', '/api/2.0/workspace/get-status?path=/Users/dev@example.com/etl/nb')).body.object_type, 'NOTEBOOK');
  assert.equal((await api('POST', '/api/2.0/workspace/import', { path: '/Users/dev@example.com/x.ipynb', format: 'JUPYTER', content: b64('{}') })).body.error_code, 'INVALID_PARAMETER_VALUE');

  const notEmpty = await api('POST', '/api/2.0/workspace/delete', { path: '/Users/dev@example.com/etl' });
  assert.equal(notEmpty.body.error_code, 'DIRECTORY_NOT_EMPTY');
  assert.equal((await api('POST', '/api/2.0/workspace/delete', { path: '/Users/dev@example.com/etl', recursive: true })).status, 200);
  const gone = await api('GET', '/api/2.0/workspace/export?path=/Users/dev@example.com/etl/nb');
  assert.equal(gone.status, 404);
  assert.equal(gone.body.message, "Path (/Users/dev@example.com/etl/nb) doesn't exist.");
});

test('Secret scopes hold Databricks secrets and Key Vault-backed scopes as records', async t => {
  const { api, call, entraToken, grant } = await workspaceFixture(t);
  assert.equal((await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'etl' })).status, 200);
  assert.equal((await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'etl' })).body.error_code, 'RESOURCE_ALREADY_EXISTS');
  assert.equal((await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'bad scope' })).body.error_code, 'INVALID_PARAMETER_VALUE');
  assert.equal((await api('POST', '/api/2.0/secrets/put', { scope: 'etl', key: 'db-password', string_value: 's3cret' })).status, 200);
  assert.equal((await api('POST', '/api/2.0/secrets/put', { scope: 'etl', key: 'blob', bytes_value: b64('raw') })).status, 200);
  assert.equal((await api('POST', '/api/2.0/secrets/put', { scope: 'etl', key: 'both', string_value: 'a', bytes_value: b64('b') })).body.error_code, 'INVALID_PARAMETER_VALUE');
  const listed = await api('GET', '/api/2.0/secrets/list?scope=etl');
  assert.deepEqual(listed.body.secrets.map(secret => secret.key), ['db-password', 'blob']);
  assert.ok(listed.body.secrets.every(secret => !('value' in secret) && Number.isInteger(secret.last_updated_timestamp)));
  assert.equal((await api('GET', '/api/2.0/secrets/get?scope=etl&key=db-password')).body.value, b64('s3cret'));

  const vault = { resource_id: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/analytics/providers/Microsoft.KeyVault/vaults/kv-lake', dns_name: 'https://kv-lake.vault.azure.net/' };
  const withPat = await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'kv', scope_backend_type: 'AZURE_KEYVAULT', backend_azure_keyvault: vault });
  assert.equal(withPat.body.message, 'Scope with Azure KeyVault must have userAADToken defined!');
  grant();
  const token = await entraToken();
  assert.equal((await call('POST', '/api/2.0/secrets/scopes/create', { token, body: { scope: 'kv', scope_backend_type: 'AZURE_KEYVAULT', backend_azure_keyvault: vault } })).status, 200);
  const scopes = await api('GET', '/api/2.0/secrets/scopes/list');
  assert.deepEqual(scopes.body.scopes, [{ name: 'etl', backend_type: 'DATABRICKS' }, { name: 'kv', backend_type: 'AZURE_KEYVAULT', keyvault_metadata: vault }]);
  assert.equal((await api('POST', '/api/2.0/secrets/put', { scope: 'kv', key: 'x', string_value: 'y' })).body.error_code, 'INVALID_PARAMETER_VALUE');

  assert.equal((await api('POST', '/api/2.0/secrets/delete', { scope: 'etl', key: 'blob' })).status, 200);
  assert.equal((await api('POST', '/api/2.0/secrets/delete', { scope: 'etl', key: 'blob' })).body.error_code, 'RESOURCE_DOES_NOT_EXIST');
  assert.equal((await api('POST', '/api/2.0/secrets/scopes/delete', { scope: 'etl' })).status, 200);
  assert.equal((await api('GET', '/api/2.0/secrets/list?scope=etl')).body.message, 'Scope etl does not exist!');
});

test('Standard workspaces only allow secret scopes managed by all users', async t => {
  const { api } = await workspaceFixture(t, { sku: 'standard' });
  const scoped = await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'etl', initial_manage_principal: 'creator' });
  assert.equal(scoped.body.error_code, 'INVALID_PARAMETER_VALUE');
  assert.equal((await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'etl', initial_manage_principal: 'users' })).status, 200);
});

test('SQL statement execution and unknown endpoints fail explicitly', async t => {
  const { api } = await workspaceFixture(t);
  const sql = await api('POST', '/api/2.0/sql/statements', { statement: 'SELECT 1', warehouse_id: 'abc' });
  assert.equal(sql.status, 501);
  assert.equal(sql.body.error_code, 'NOT_IMPLEMENTED');
  const unknown = await api('POST', '/api/2.0/unity-catalog/catalogs', {});
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error_code, 'ENDPOINT_NOT_FOUND');
});
