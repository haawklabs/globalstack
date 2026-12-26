import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createAppInsightsHandler, createAppInsightsServer } from '../../azure-data-plane/src/app-insights-router.mjs';
import { createAppInsightsStore } from '../../azure-data-plane/src/app-insights-store.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { localizeConnectionString, resolveNativeAppInsightsEndpoint } from '../../azure-data-plane/src/native-app-insights-endpoint.mjs';
import { createNativeContainerAppPlatform } from '../../azure-data-plane/src/native-container-app-platform.mjs';

const subscription = '00000000-0000-0000-0000-000000000000', tenant = '11111111-1111-4111-8111-111111111111';
const group = `/subscriptions/${subscription}/resourceGroups/gateway`;
const componentId = `${group}/providers/Microsoft.Insights/components/gateway-insights`;
const workspaceId = `${group}/providers/Microsoft.OperationalInsights/workspaces/gateway-logs`;
const serviceId = `${group}/providers/Microsoft.ApiManagement/service/gateway`;
const ikey = '5b5e1c1a-1111-4222-8333-444455556666', appId = '6c6f2d2b-1111-4222-8333-444455556666';

const add = (store, id, type, properties) => store.resources.set(id.toLowerCase(), { id, type, name: id.split('/').at(-1), properties });
const query = (port, path, body, headers = {}) => new Promise((resolve, reject) => {
  const bytes = Buffer.from(JSON.stringify(body));
  const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', 'content-length': bytes.length, ...headers } }, res => {
    const chunks = []; res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
  });
  req.on('error', reject); req.end(bytes);
});

test('APIM token metrics and LLM logs flow into Application Insights and the diagnostic setting workspace', () => {
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  add(store, componentId, 'Microsoft.Insights/components', { InstrumentationKey: ikey, AppId: appId, WorkspaceResourceId: workspaceId });
  add(store, serviceId, 'Microsoft.ApiManagement/service', {});
  add(store, `${serviceId}/providers/Microsoft.Insights/diagnosticSettings/llm`, 'Microsoft.Insights/diagnosticSettings',
    { workspaceId, logs: [{ category: 'GatewayLlmLogs', enabled: true }] });
  runtime.appInsightsStore.registerComponent({ resourceId: componentId, name: 'gateway-insights', appId, instrumentationKey: ikey, workspace: { resourceId: workspaceId } });
  runtime.appInsightsStore.registerWorkspace({ resourceId: workspaceId, customerId: '7d7a3e3c-1111-4222-8333-444455556666', name: 'gateway-logs' });
  const router = runtime.apiManagementRouter;
  for (const [name, value] of [['Total Tokens', 30], ['Prompt Tokens', 20]]) {
    router.metricsSink({ time: '2026-11-20T10:00:00.000Z', serviceName: 'gateway', namespace: 'openai', name, value,
      dimensions: { Team: 'alpha', Model: 'gpt-4o' }, logger: { loggerId: 'insights', resourceId: componentId } });
  }
  const metrics = runtime.appInsightsStore.queryApp({ appId,
    query: 'customMetrics | where name == "Total Tokens" | project value, team = tostring(customDimensions.Team), model = tostring(customDimensions.Model)' });
  assert.deepEqual(metrics.body.tables[0].rows, [[30, 'alpha', 'gpt-4o']]);
  router.llmLogSink({ ServiceName: 'gateway', CorrelationId: 'corr-1', ModelName: 'gpt-4o', TotalTokens: 30, Type: 'ApiManagementGatewayLlmLog' });
  router.llmLogSink({ ServiceName: 'other-gateway', CorrelationId: 'corr-2', TotalTokens: 1 });
  const logs = runtime.appInsightsStore.queryWorkspace({ workspaceId: 'gateway-logs', query: 'ApiManagementGatewayLlmLog | project CorrelationId, TotalTokens, _ResourceId' });
  assert.deepEqual(logs.body.tables[0].rows, [['corr-1', 30, serviceId.toLowerCase()]]);
});

test('APIM gateway requests reach ApiManagementGatewayLogs and Application Insights with their dependencies', () => {
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  add(store, componentId, 'Microsoft.Insights/components', { InstrumentationKey: ikey, AppId: appId, WorkspaceResourceId: workspaceId });
  add(store, serviceId, 'Microsoft.ApiManagement/service', {});
  add(store, `${serviceId}/providers/Microsoft.Insights/diagnosticSettings/gateway`, 'Microsoft.Insights/diagnosticSettings',
    { workspaceId, logs: [{ category: 'GatewayLogs', enabled: true }] });
  // Stored by an import, without the check a write goes through.
  for (const [name, logs] of [['a', [null]], ['b', {}]]) add(store, `${serviceId}/providers/Microsoft.Insights/diagnosticSettings/${name}`, 'Microsoft.Insights/diagnosticSettings', { workspaceId, logs });
  runtime.appInsightsStore.registerComponent({ resourceId: componentId, name: 'gateway-insights', appId, instrumentationKey: ikey, workspace: { resourceId: workspaceId } });
  runtime.appInsightsStore.registerWorkspace({ resourceId: workspaceId, customerId: '7d7a3e3c-1111-4222-8333-444455556666', name: 'gateway-logs' });
  const correlationId = '0f0e0d0c-1111-4222-8333-444455556666';
  runtime.apiManagementRouter.gatewayLogSink({ time: '2026-11-20T10:00:00.000Z', durationMs: 1250, correlationId, serviceName: 'gateway', apiId: 'openai', operationId: 'chat',
    method: 'POST', url: 'https://gateway.azure-api.net/openai/chat', status: 200, backendUrl: 'https://models.openai.azure.com/openai/chat', backendStatus: 200,
    dependencies: [{ target: 'safety.cognitiveservices.azure.com', name: 'POST /contentsafety/text:analyze', status: 200, ms: 40 },
      { target: 'models.openai.azure.com', name: 'POST /openai/chat', status: 200, ms: 1200 }], logger: { resourceId: componentId } });
  const logs = runtime.appInsightsStore.queryWorkspace({ workspaceId: 'gateway-logs', query: `ApiManagementGatewayLogs | where CorrelationId == '${correlationId}' | project CorrelationId, BackendUrl, ResponseCode` });
  assert.deepEqual(logs.body.tables[0].rows, [[correlationId, 'https://models.openai.azure.com/openai/chat', 200]]);
  const requests = runtime.appInsightsStore.queryWorkspace({ workspaceId: 'gateway-logs', query: `AppRequests | where tostring(Properties['Request Id']) == '${correlationId}' | project OperationId, DurationMs` });
  assert.deepEqual(requests.body.tables[0].rows, [[correlationId.replace(/-/g, ''), 1250]]);
  const dependencies = runtime.appInsightsStore.queryWorkspace({ workspaceId: 'gateway-logs', query: `AppDependencies | where OperationId in ('${correlationId.replace(/-/g, '')}') | project Target` });
  assert.deepEqual(dependencies.body.tables[0].rows.map(row => row[0]).sort(), ['models.openai.azure.com', 'safety.cognitiveservices.azure.com']);
});

test('query endpoints require an Entra token for the API audience and a reader role', async t => {
  const pair = await generateKeyPair('RS256');
  const key = { ...await exportJWK(pair.publicKey), kid: 'insights', alg: 'RS256', use: 'sig' };
  const issuer = 'https://identity.globalstack.test/insights', principal = '22222222-2222-4222-8222-222222222222';
  const token = async audience => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: issuer, tid: tenant, oid: principal, aud: audience, iat: now, nbf: now - 1, exp: now + 300 })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid }).sign(pair.privateKey);
  };
  const store = createAppInsightsStore();
  store.registerComponent({ resourceId: componentId, name: 'gateway-insights', appId, instrumentationKey: ikey, workspace: { resourceId: workspaceId } });
  store.registerWorkspace({ resourceId: workspaceId, customerId: '7d7a3e3c-1111-4222-8333-444455556666', name: 'gateway-logs' });
  const resourceStore = { resources: new Map() };
  const server = createAppInsightsServer({ store, resourceStore, trusts: [{ issuer, tenantId: tenant, subscriptionIds: [subscription], jwks: { keys: [key] } }] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port, body = { query: 'requests | count' };
  const appPath = `/v1/apps/${appId}/query`, workspacePath = '/v1/workspaces/7d7a3e3c-1111-4222-8333-444455556666/query';
  assert.equal((await query(port, appPath, body, { 'x-api-key': 'key' })).status, 403);
  assert.equal((await query(port, appPath, body, { authorization: 'Bearer not-a-token' })).status, 401);
  assert.equal((await query(port, appPath, body, { authorization: `Bearer ${await token('https://api.loganalytics.io')}` })).status, 401);
  const appToken = `Bearer ${await token('https://api.applicationinsights.io')}`;
  assert.equal((await query(port, appPath, body, { authorization: appToken })).status, 403, 'no role yet');
  add(resourceStore, `${group}/providers/Microsoft.Authorization/roleAssignments/a1`, 'Microsoft.Authorization/roleAssignments', { principalId: principal, scope: group,
    roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/43d0d8ad-25c7-4714-9337-8ba259a9fe05` });
  const allowed = await query(port, appPath, body, { authorization: appToken });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body.tables[0].rows, [[0]]);
  assert.equal((await query(port, workspacePath, { query: 'AppRequests | count' }, { authorization: `Bearer ${await token('https://api.loganalytics.io')}` })).status, 200);
});

test('native Container Apps reach local ingestion through the Azure host in APPLICATIONINSIGHTS_CONNECTION_STRING', async () => {
  const azure = `InstrumentationKey=${ikey};IngestionEndpoint=https://eastus-8.in.applicationinsights.azure.com/;LiveEndpoint=https://eastus.livediagnostics.monitor.azure.com/;ApplicationId=${appId}`;
  assert.equal(resolveNativeAppInsightsEndpoint({ APPLICATIONINSIGHTS_CONNECTION_STRING: azure }).hostname, 'eastus-8.in.applicationinsights.azure.com');
  assert.equal(resolveNativeAppInsightsEndpoint({ APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=${ikey};IngestionEndpoint=http://127.0.0.1:10011/` }).hostname,
    'local.in.applicationinsights.azure.com');
  assert.equal(localizeConnectionString(azure, 'h.in.applicationinsights.azure.com', 4433),
    `InstrumentationKey=${ikey};ApplicationId=${appId};IngestionEndpoint=https://h.in.applicationinsights.azure.com:4433/;LiveEndpoint=https://h.in.applicationinsights.azure.com:4433/`);

  const store = createAppInsightsStore();
  store.registerComponent({ resourceId: componentId, name: 'gateway-insights', appId, instrumentationKey: ikey });
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-insights-platform-'));
  let platform;
  try {
    const prepare = createNativeContainerAppPlatform({
      identityService: { trust: {}, bind: () => ({ identityHeader: 'h', handler: (_req, res) => { res.writeHead(403); res.end(); }, revoke() {} }) },
      storageRouter: () => ({ account: () => null }), store: { resources: new Map() },
      appInsightsHandler: () => createAppInsightsHandler({ store }) });
    platform = await prepare({ resource: { id: `${group}/providers/Microsoft.App/containerApps/agent-app`, type: 'Microsoft.App/containerApps', name: 'agent-app',
      properties: { template: { containers: [{ env: [{ name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: azure }] }] } } },
    signal: new AbortController().signal, directory, gateway: '127.0.0.1' });
    assert.deepEqual(platform.extraHosts, ['eastus-8.in.applicationinsights.azure.com:127.0.0.1']);
    const ingestion = new URL(/IngestionEndpoint=([^;]+)/.exec(platform.env.APPLICATIONINSIGHTS_CONNECTION_STRING)[1]);
    assert.equal(ingestion.hostname, 'eastus-8.in.applicationinsights.azure.com');
    const ca = await readFile(join(directory, 'container-agent-app-ca.pem'));
    const payload = Buffer.from(JSON.stringify([{ name: 'Microsoft.ApplicationInsights.Event', iKey: ikey, time: new Date().toISOString(),
      data: { baseType: 'EventData', baseData: { ver: 2, name: 'agent.started' } } }]));
    const status = await new Promise((resolve, reject) => {
      const req = httpsRequest(new URL('v2.1/track', ingestion), { method: 'POST', ca, headers: { 'content-type': 'application/json', 'content-length': payload.length },
        lookup: (_hostname, options, callback) => options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4) },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end(payload);
    });
    assert.equal(status, 200);
    assert.deepEqual(store.queryApp({ appId, query: 'customEvents | project name' }).body.tables[0].rows, [['agent.started']]);
  } finally {
    await platform?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
