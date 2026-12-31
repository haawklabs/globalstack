import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createAppInsightsServer, localConnectionString } from '../../azure-data-plane/src/app-insights-router.mjs';
import { createAppInsightsStore, parseDuration } from '../../azure-data-plane/src/app-insights-store.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { runKql } from '../../azure-data-plane/src/kql.mjs';

const ikey = '0f1e2d3c-4b5a-4968-8776-655443322110', appId = 'a1b2c3d4-0000-4000-8000-000000000001'; // gitleaks:allow Placeholder test values.
const workspaceId = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/logs';
const componentId = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Insights/components/agent';

function envelope(baseType, baseData, tags = {}) {
  const kind = { RequestData: 'Request', RemoteDependencyData: 'RemoteDependency', MessageData: 'Message', EventData: 'Event', MetricData: 'Metric', ExceptionData: 'Exception' }[baseType];
  return { name: `Microsoft.ApplicationInsights.${kind}`, iKey: ikey, time: '2026-11-20T10:00:00.000Z', tags: { 'ai.cloud.role': 'agent', ...tags },
    data: { baseType, baseData: { ver: 2, ...baseData } } };
}

async function serve(t) {
  const store = createAppInsightsStore({ now: () => Date.parse('2026-11-20T10:05:00Z') });
  store.registerWorkspace({ resourceId: workspaceId, customerId: '99999999-0000-4000-8000-000000000009', name: 'logs' });
  store.registerComponent({ resourceId: componentId, name: 'agent', appId, instrumentationKey: ikey, workspace: { resourceId: workspaceId } });
  const server = createAppInsightsServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path,
      headers: { 'content-type': 'application/json', ...(bytes ? { 'content-length': bytes.length } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
    });
    req.on('error', reject); req.end(bytes);
  });
  return { store, call, port: server.address().port };
}

test('track ingests OpenTelemetry-style spans and the query API correlates them by operation_Id', async t => {
  const { call } = await serve(t);
  const trace = '4bf92f3577b34da6a3ce929d0e0e4736';
  const batch = [
    envelope('RequestData', { id: 'span-agent', name: 'invoke_agent support', duration: '00:00:01.250', success: true, responseCode: '0',
      properties: { 'gen_ai.operation.name': 'invoke_agent', ticketId: 'T-1' } }, { 'ai.operation.id': trace, 'ai.operation.name': 'invoke_agent' }),
    envelope('RemoteDependencyData', { id: 'span-tool', name: 'execute_tool lookup_customer', duration: '00:00:00.040', success: true, resultCode: '0', type: 'GenAI',
      properties: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup_customer' } }, { 'ai.operation.id': trace, 'ai.operation.parentId': 'span-agent' }),
    envelope('MessageData', { message: 'tool output passed to shields', severityLevel: 'Warning' }, { 'ai.operation.id': trace }),
    envelope('EventData', { name: 'refund.proposed', properties: { amount: '42' } }, { 'ai.operation.id': trace }),
    envelope('ExceptionData', { exceptions: [{ typeName: 'TimeoutError', message: 'tool timed out' }] }, { 'ai.operation.id': trace }),
  ];
  const tracked = await call('POST', '/v2.1/track', gzipSync(Buffer.from(JSON.stringify(batch))), { 'content-encoding': 'gzip' });
  assert.equal(tracked.status, 200);
  assert.deepEqual(tracked.body, { itemsReceived: 5, itemsAccepted: 5, appId: null, errors: [] });

  const auth = { authorization: 'Bearer local' };
  const deps = await call('POST', `/v1/apps/${appId}/query`, { query: `dependencies | where operation_Id == "${trace}" | project name, operation_ParentId, tool = tostring(customDimensions["gen_ai.tool.name"]), duration` }, auth);
  assert.equal(deps.status, 200);
  assert.deepEqual(deps.body.tables[0].columns.map(column => column.name), ['name', 'operation_ParentId', 'tool', 'duration']);
  assert.deepEqual(deps.body.tables[0].rows, [['execute_tool lookup_customer', 'span-agent', 'lookup_customer', 40]]);
  const requests = await call('GET', `/v1/apps/${appId}/query?query=${encodeURIComponent(`requests | where customDimensions.ticketId == "T-1" | project id, duration, success`)}`, undefined, auth);
  assert.deepEqual(requests.body.tables[0].rows, [['span-agent', 1250, true]]);
  const traces = await call('POST', `/v1/apps/${appId}/query`, { query: 'traces | project message, severityLevel' }, auth);
  assert.deepEqual(traces.body.tables[0].rows, [['tool output passed to shields', 2]]);
  const workspace = await call('POST', '/v1/workspaces/99999999-0000-4000-8000-000000000009/query', { query: `AppDependencies | where OperationId == "${trace}" | project Name, ParentId` }, auth);
  assert.deepEqual(workspace.body.tables[0].rows, [['execute_tool lookup_customer', 'span-agent']]);

  assert.equal((await call('POST', `/v1/apps/${appId}/query`, { query: 'requests | take 1' })).status, 403);
  const unknown = await call('POST', `/v1/apps/${appId}/query`, { query: 'nosuchtable | take 1' }, auth);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.innererror.code, 'SemanticError');
  const partial = await call('POST', '/v2/track', [batch[0], { ...batch[0], iKey: '00000000-0000-0000-0000-000000000000' }]);
  assert.equal(partial.status, 206);
  assert.deepEqual(partial.body.errors, [{ index: 1, statusCode: 400, message: 'Invalid instrumentation key' }]);
});

test('token metrics summarize by team and model, and APIM LLM logs are queryable in the workspace', async t => {
  const { store, call } = await serve(t);
  const metric = (team, model, value) => envelope('MetricData', { metrics: [{ name: 'Total Tokens', value }], properties: { Team: team, Model: model } });
  await call('POST', '/v2/track', [metric('alpha', 'gpt-4o', 100), metric('alpha', 'gpt-4o', 50), metric('beta', 'gpt-4o-mini', 7)]);
  const summary = await call('POST', `/v1/apps/${appId}/query`, {
    query: 'customMetrics | where name == "Total Tokens" | summarize tokens = sum(value), calls = count() by team = tostring(customDimensions.Team), model = tostring(customDimensions.Model) | order by tokens desc' },
  { 'x-api-key': 'local' });
  assert.deepEqual(summary.body.tables[0].rows, [['alpha', 'gpt-4o', 150, 2], ['beta', 'gpt-4o-mini', 7, 1]]);

  const empty = await call('POST', '/v1/workspaces/logs/query', { query: 'ApiManagementGatewayLlmLog | count' }, { authorization: 'Bearer x' });
  assert.deepEqual(empty.body.tables[0].rows, [[0]]);
  store.writeLogs({ workspace: workspaceId, table: 'ApiManagementGatewayLlmLog', rows: [
    { CorrelationId: 'c-1', DeploymentName: 'chat', ModelName: 'gpt-4o', PromptTokens: 10, CompletionTokens: 5, TotalTokens: 15 },
    { CorrelationId: 'c-2', DeploymentName: 'chat', ModelName: 'gpt-4o', PromptTokens: 3, CompletionTokens: 2, TotalTokens: 5 }] });
  const logs = await call('POST', `/v1/workspaces/${encodeURIComponent(workspaceId)}/query`, { query: 'ApiManagementGatewayLlmLog | where CorrelationId == "c-1" | project TotalTokens, ModelName' }, { authorization: 'Bearer x' });
  assert.deepEqual(logs.body.tables[0].rows, [[15, 'gpt-4o']]);
});

test('KQL subset helpers', () => {
  assert.equal(parseDuration('1.02:03:04.500'), ((26 * 60 + 3) * 60 + 4.5) * 1000);
  const rows = [{ n: 1, s: 'Alpha beta' }, { n: 3, s: 'gamma' }, { n: 2, s: 'delta' }];
  const result = runKql('T | where n > 1 and s !has "beta" | top 1 by n asc | project s', { T: rows });
  assert.deepEqual(result.tables[0].rows, [['delta']]);
  assert.deepEqual(runKql('T | where s contains "ALPHA" or n in (3) | summarize count()', { T: rows }).tables[0].rows, [[2]]);
});

test('KQL string literals decode newline, tab and carriage return escapes', () => {
  const rows = [{ n: 1, s: 'a\tb' }, { n: 2, s: 'line1\nline2' }, { n: 3, s: 'atb' }, { n: 4, s: 'cr\rlf' }];
  const run = query => runKql(query, { T: rows }).tables[0].rows.flat();
  assert.deepEqual(run(String.raw`T | where s == "a\tb" | project n`), [1]);
  assert.deepEqual(run(String.raw`T | where s contains '1\n' | project n`), [2]);
  assert.deepEqual(run(String.raw`T | where s == "cr\rlf" | project n`), [4]);
  assert.deepEqual(run(String.raw`T | take 1 | project x = "C:\\dir \"q\""`), ['C:\\dir "q"']);
  assert.deepEqual(run(String.raw`T | take 1 | project x = "literal\\n"`), ['literal\\n']);
});

test('KQL union combines tables with an outer union of columns', () => {
  const tables = { Deps: [{ Name: 'execute_tool get_order', Properties: { 'support.correlation_id': 'c-1' }, Target: 'mcp' }],
    Reqs: [{ Name: 'POST /tickets', Properties: { 'support.correlation_id': 'c-1' }, Url: 'https://x' }, { Name: 'GET /health', Properties: {}, Url: 'https://y' }] };
  const result = runKql("union Deps, Reqs | where tostring(Properties['support.correlation_id']) == 'c-1' | project Name, Target, Url", tables);
  assert.deepEqual(result.tables[0].rows, [['execute_tool get_order', 'mcp', null], ['POST /tickets', null, 'https://x']]);
  assert.deepEqual(runKql('union Deps, Reqs', tables).tables[0].columns.map(column => column.name), ['Name', 'Properties', 'Target', 'Url']);
  assert.deepEqual(runKql('union Deps | count', tables).tables[0].rows, [[1]]);
  assert.throws(() => runKql('union Deps, Missing', tables), /Missing/);
  assert.throws(() => runKql('union kind=inner Deps, Reqs', tables), /not supported/);
});

test('components expose a connection string for the local ingestion endpoint and the runtime registers them', async t => {
  const previous = process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT;
  process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT = 'http://127.0.0.1:10011';
  t.after(() => {
    if (previous === undefined) delete process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT;
    else process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT = previous;
  });
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  await new Promise(resolve => arm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => arm.close(resolve)));
  const put = (path, body) => new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const req = request({ host: '127.0.0.1', port: arm.address().port, method: 'PUT', path,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
    });
    req.on('error', reject); req.end(bytes);
  });
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg';
  assert.ok([200, 201].includes((await put(`${group}?api-version=2021-04-01`, { location: 'eastus' })).status));
  const created = await put(`${group}/providers/Microsoft.Insights/components/agent?api-version=2020-02-02`, { location: 'eastus', kind: 'web', properties: { Application_Type: 'web' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.match(created.body.properties.ConnectionString, /IngestionEndpoint=http:\/\/127\.0\.0\.1:10011\/;/);
  const result = runtime.appInsightsStore.track([{ ...envelope('EventData', { name: 'ping' }), iKey: created.body.properties.InstrumentationKey }]);
  assert.equal(result.status, 200);
  assert.match(localConnectionString({ instrumentationKey: 'k', appId: 'a', ingestionEndpoint: 'http://h:1' }), /IngestionEndpoint=http:\/\/h:1\/;/);
});

test('private snapshot preserves linked telemetry and workspace aliases without re-ingesting', () => {
  function create(id = appId) {
    const store = createAppInsightsStore({ maxRowsPerTable: 1 });
    store.registerWorkspace({ resourceId: workspaceId, customerId: 'customer', name: 'logs' });
    store.registerComponent({ resourceId: componentId, name: 'agent', appId: id,
      instrumentationKey: ikey, workspace: { resourceId: workspaceId } });
    return store;
  }
  const seed = create();
  seed.track([envelope('MessageData', { message: 'first' })]);
  seed.writeLogs({ workspace: 'logs', table: 'ApiManagementGatewayLlmLog', rows: [{ ModelName: 'model' }] });
  const snapshot = structuredClone(seed.captureSnapshot());
  const target = create();
  for (let i = 0; i < 2; i++) {
    target.restoreSnapshot(snapshot);
    assert.deepEqual(target.queryApp({ appId, query: 'traces | project message, itemId' }),
      seed.queryApp({ appId, query: 'traces | project message, itemId' }));
    for (const id of ['customer', 'logs', workspaceId]) {
      const query = text => target.queryWorkspace({ workspaceId: id, query: text }).body.tables[0].rows;
      assert.deepEqual(query('AppTraces | project Message'), [['first']]);
      assert.deepEqual(query('ApiManagementGatewayLlmLog | project ModelName'), [['model']]);
    }
    target.track([envelope('MessageData', { message: 'next' })]);
    assert.deepEqual(target.queryApp({ appId, query: 'traces | project message' }).body.tables[0].rows, [['next']]);
  }
  assert.throws(() => create('changed').restoreSnapshot(snapshot), /component/);
});

test('component billing features retain omitted fields until deletion', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'rg', { location: 'eastus' });
  const call = createReplayTransport({ store });
  const component = componentId + '?api-version=2020-02-02';
  const billing = componentId + '/currentbillingfeatures?api-version=2015-05-01';
  const create = () => call('PUT', component, { location: 'eastus', kind: 'web', properties: { Application_Type: 'web' } });
  const defaults = { CurrentBillingFeatures: ['Basic'], DataVolumeCap: {
    Cap: 100, StopSendNotificationWhenHitThreshold: false, StopSendNotificationWhenHitCap: false } };
  assert.equal((await create()).status, 200);
  const first = await call('GET', billing);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, defaults);
  const update = await call('PUT', billing, { DataVolumeCap: { Cap: 100, StopSendNotificationWhenHitCap: false } });
  assert.equal(update.status, 200);
  assert.deepEqual(update.body, defaults);
  const unsupported = componentId + '/currentbillingfeatures?api-version=bogus';
  for (const method of ['GET', 'PUT']) {
    const rejected = await call(method, unsupported, method === 'PUT' ? { DataVolumeCap: { Cap: 17 } } : undefined);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error.code, 'NoRegisteredProviderFound');
  }
  assert.deepEqual((await call('GET', billing)).body, defaults);
  await call('PUT', billing, { DataVolumeCap: { WarningThreshold: 80 } });
  const deployment = `/subscriptions/${store.subscriptionId}/resourceGroups/rg/providers/Microsoft.Resources/deployments/billing?api-version=2025-04-01`;
  const value = `[reference('${componentId}', '2020-02-02', 'Full').globalstack.billingFeatures]`;
  const result = await call('PUT', deployment, { properties: { mode: 'Incremental',
    template: { resources: [], outputs: { billing: { type: 'object', value } } } } });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplate');
  assert.equal((await call('PUT', billing, { DataVolumeCap: { Cap: 20, WarningThreshold: 101 } })).status, 400);
  assert.equal((await call('PUT', billing, { DataVolumeCap: { Extra: true } })).status, 501);
  const previous = process.env.GLOBALSTACK_ARM_DIAGNOSTICS;
  t.after(() => {
    if (previous === undefined) delete process.env.GLOBALSTACK_ARM_DIAGNOSTICS;
    else process.env.GLOBALSTACK_ARM_DIAGNOSTICS = previous;
  });
  process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';
  const updated = await create();
  assert.equal(updated.status, 200);
  assert.doesNotMatch(JSON.stringify(updated.body), /DataVolumeCap/);
  const read = await call('GET', component);
  assert.equal(read.status, 200);
  assert.equal(read.body.globalstack.billingFeatures, undefined);
  restoreState(store, JSON.stringify(serializeState(store)));
  assert.deepEqual((await call('GET', billing)).body, { ...defaults, DataVolumeCap: { ...defaults.DataVolumeCap, WarningThreshold: 80 } });
  await call('DELETE', component);
  for (const method of ['GET', 'PUT']) {
    const missing = await call(method, billing);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'ResourceNotFound');
  }
  await create();
  assert.deepEqual((await call('GET', billing)).body, defaults);
});
