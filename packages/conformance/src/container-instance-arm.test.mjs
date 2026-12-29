import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createContainerGroupRuntime } from '../../azure-data-plane/src/container-group-runtime.mjs';
import { DockerWorkloadsDisabledError } from '../../azure-data-plane/src/docker-workloads.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const captures = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/container-groups.json', import.meta.url), 'utf8'));
const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/aci-probe`;
const groups = `${group}/providers/Microsoft.ContainerInstance/containerGroups`;
const identityId = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-probe-aci`;
const image = 'mcr.microsoft.com/azuredocs/aci-helloworld';
const container = (name, extra = {}) => ({ name, properties: { image, resources: { requests: { cpu: 0.5, memoryInGB: 0.5 } }, ...extra } });
const groupBody = (containers, extra = {}) => ({ location: captures.location, properties: { containers, osType: 'Linux', ...extra } });

async function fixture(t, options = {}) {
  const store = new ResourceStore();
  const server = createArmServer({ store, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  async function call(method, path, body, { apiVersion = captures.apiVersion, query = {} } = {}) {
    const url = new URL(path.startsWith('http') ? path : `${origin}${path}`);
    if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', apiVersion);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = method === 'HEAD' ? '' : await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  assert.equal((await call('PUT', group, { location: captures.location }, { apiVersion: '2022-09-01' })).status, 201);
  return { store, origin, call };
}

// Replaces what Azure generates with the placeholders of the sanitized captures and drops the local runtime note.
function normalized(body) {
  if (body === null) return null;
  const copy = JSON.parse(JSON.stringify(body).replace(/"(principalId|clientId|tenantId)":"[0-9a-f-]{36}"/g, '"$1":"<guid>"'));
  for (const item of copy.value ?? [copy]) delete item.properties?.instanceView?.globalstack;
  return copy;
}

// The stored group without what only a running container can supply.
function record(body) {
  const copy = normalized(body);
  for (const item of copy.value ?? [copy]) {
    const properties = item.properties;
    for (const entry of properties.containers) delete entry.properties.instanceView;
    if (properties.instanceView) properties.instanceView = { ...properties.instanceView, state: '<state>' };
    delete properties.ipAddress?.ip;
  }
  return copy;
}

test('container group requests replay the Azure captures in capture order', async t => {
  const { call } = await fixture(t);
  assert.equal((await call('PUT', identityId, { location: captures.location }, { apiVersion: '2023-01-31' })).status, 201);
  const operations = new Map();
  const unsupportedGroups = new Set();
  const replayed = {};
  for (const step of captures.steps) {
    if (step.replay === 'skip') { assert.ok(step.reason, step.label); continue; }
    replayed[step.replay] = (replayed[step.replay] ?? 0) + 1;
    if (step.replay === 'operation') {
      const source = step.label.replace(/-asyncop.*$/, '');
      const url = operations.get(source) ?? operations.get(`${source}-put`);
      assert.ok(url, `${step.label}: no operation URL was issued by ${source}`);
      assert.equal(new URL(url).pathname.replace(/[^/]+$/, '<operation>'), step.path, step.label);
      assert.equal(new URL(url).searchParams.get('api-version'), step.apiVersion, step.label);
      const result = await call('GET', url);
      assert.equal(result.status, 200, step.label);
      assert.deepEqual(Object.keys(result.body), Object.keys(step.response), step.label);
      assert.equal(result.body.id.toLowerCase(), step.response.id.toLowerCase(), step.label);
      assert.ok(['Pending', 'Creating', 'Updating', 'Succeeded'].includes(step.response.status) && result.body.status === 'Succeeded', step.label);
      assert.deepEqual(result.body.properties, { events: [] }, step.label);
      continue;
    }
    const result = await call(step.method, step.path, step.body, { query: step.query });
    const where = `${step.label}: ${result.status} ${JSON.stringify(result.body)}`;
    if (result.headers.has('azure-asyncoperation')) operations.set(step.label, result.headers.get('azure-asyncoperation'));
    if (step.replay === 'unsupported') {
      assert.equal(result.status, 501, where);
      assert.equal(result.body.error.code, 'GlobalStackContainerGroupShapeNotSupported', where);
      assert.ok(result.body.error.target && result.body.error.message.startsWith(result.body.error.target), where);
      if (step.status === 201) unsupportedGroups.add(step.path.split('/').at(-1));
      continue;
    }
    if (step.replay === 'runtime') {
      assert.equal(result.status, 501, where);
      assert.equal(result.body.error.code, 'GlobalStackRouteNotImplemented', where);
      assert.match(result.body.error.message, /Docker workloads are disabled/, where);
      continue;
    }
    assert.equal(result.status, step.status, where);
    assert.equal(result.headers.has('azure-asyncoperation'), Boolean(step.headers['azure-asyncoperation']), `${step.label}: azure-asyncoperation header`);
    if (step.replay === 'status') continue;
    if (step.replay === 'record') {
      const expected = record(step.response);
      // A listing cannot hold the groups whose creation answered 501 locally.
      if (expected.value) expected.value = expected.value.filter(item => !unsupportedGroups.has(item.name));
      const actual = record(result.body);
      // Azure was still moving some captured groups; a metadata-only group has nothing to wait for.
      for (const [index, item] of (expected.value ?? [expected]).entries()) {
        const local = (actual.value ?? [actual])[index];
        if (item.properties.provisioningState !== 'Succeeded' && local) local.properties.provisioningState = item.properties.provisioningState;
      }
      assert.deepEqual(actual, expected, where);
      continue;
    }
    assert.equal(step.replay, 'exact', step.label);
    assert.deepEqual(normalized(result.body), step.response, where);
  }
  for (const kind of ['exact', 'record', 'operation', 'runtime', 'unsupported']) assert.ok(replayed[kind] > 0, `no ${kind} step was replayed`);
});

test('secure environment values and registry passwords are stored nowhere a read can reach', async t => {
  const { call, store } = await fixture(t);
  const body = groupBody([container('app', { environmentVariables: [{ name: 'PLAIN', value: 'plain-value' }, { name: 'TOKEN', secureValue: 'secure-value-1' }] })],
    { imageRegistryCredentials: [{ server: 'registry.example.com', username: 'puller', password: 'registry-password-1' }] });
  const created = await call('PUT', `${groups}/cg-secret`, body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const read = await call('GET', `${groups}/cg-secret`);
  assert.deepEqual(read.body.properties.containers[0].properties.environmentVariables, [{ name: 'PLAIN', value: 'plain-value' }, { name: 'TOKEN' }]);
  assert.deepEqual(read.body.properties.imageRegistryCredentials, [{ server: 'registry.example.com', username: 'puller', isDelegatedIdentity: false }]);
  const listed = await call('GET', groups);
  const everything = await call('GET', `${group}/resources`, undefined, { apiVersion: '2021-04-01' });
  const removed = await call('DELETE', `${groups}/cg-secret`);
  for (const text of [created, read, listed, everything, removed].map(result => JSON.stringify(result.body)).concat(JSON.stringify([...store.resources.values()]))) {
    assert.ok(!text.includes('secure-value-1') && !text.includes('registry-password-1'));
  }
  // The same body is recognised as unchanged, so the secure value is compared even though it is never returned.
  assert.equal((await call('PUT', `${groups}/cg-secret`, body)).status, 201);
  assert.equal((await call('PUT', `${groups}/cg-secret`, body)).status, 200);
  body.properties.containers[0].properties.environmentVariables[1].secureValue = 'secure-value-2';
  assert.equal((await call('PUT', `${groups}/cg-secret`, body)).status, 201);
});

test('request shapes that are not implemented answer 501 and name the property', async t => {
  const { call } = await fixture(t);
  const cases = [
    ['properties.containers[1]', groupBody([container('app'), container('side')])],
    ['properties.containers[0].properties.volumeMounts', groupBody([container('app', { volumeMounts: [{ name: 'data', mountPath: '/data' }] })], { volumes: [{ name: 'data', emptyDir: {} }] })],
    ['properties.volumes', groupBody([container('app')], { volumes: [{ name: 'data', emptyDir: {} }] })],
    ['properties.containers[0].properties.livenessProbe', groupBody([container('app', { livenessProbe: { httpGet: { port: 80 } } })])],
    ['properties.containers[0].properties.resources.requests.gpu', groupBody([{ name: 'app', properties: { image, resources: { requests: { cpu: 1, memoryInGB: 1, gpu: { count: 1, sku: 'K80' } } } } }])],
    ['properties.containers[0].properties.resources.limits', groupBody([{ name: 'app', properties: { image, resources: { requests: { cpu: 1, memoryInGB: 1 }, limits: { cpu: 1 } } } }])],
    ['properties.initContainers', groupBody([container('app')], { initContainers: [container('init')] })],
    ['properties.subnetIds', groupBody([container('app')], { subnetIds: [{ id: `${group}/providers/Microsoft.Network/virtualNetworks/v/subnets/s` }] })],
    ['properties.diagnostics', groupBody([container('app')], { diagnostics: { logAnalytics: { workspaceId: 'w', workspaceKey: 'k' } } })],
    ['properties.osType', groupBody([container('app')], { osType: 'Windows' })],
    ['properties.sku', groupBody([container('app')], { sku: 'Confidential' })],
    ['properties.imageRegistryCredentials[0].identity', groupBody([container('app')], { imageRegistryCredentials: [{ server: 'registry.example.com', identity: identityId }] })],
    ['zones', { ...groupBody([container('app')]), zones: ['1'] }],
    ['properties.notARealProperty', groupBody([container('app')], { notARealProperty: true })],
  ];
  for (const [property, body] of cases) {
    const result = await call('PUT', `${groups}/cg-gap`, body);
    assert.equal(result.status, 501, `${property}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.error.code, 'GlobalStackContainerGroupShapeNotSupported');
    assert.equal(result.body.error.target, property);
    assert.equal(result.body.error.details[0].code, 'ExplicitGap');
  }
  assert.equal((await call('GET', `${groups}/cg-gap`)).status, 404);
  const empty = groupBody([container('app', { command: [], environmentVariables: [] })], { initContainers: [], volumes: [] });
  assert.equal((await call('PUT', `${groups}/cg-gap`, { ...empty, zones: [] })).status, 201);
  const saved = (await call('GET', `${groups}/cg-gap`)).body;
  assert.deepEqual(saved.zones ?? [], []);
  assert.deepEqual(saved.properties.volumes ?? [], []);
  for (const [method, path] of [['POST', 'containers/app/exec'], ['POST', 'containers/app/attach'], ['GET', 'outboundNetworkDependenciesEndpoints']]) {
    const result = await call(method, `${groups}/cg-gap/${path}`, method === 'POST' ? {} : undefined);
    assert.equal(result.status, 501, path);
    assert.equal(result.body.error.code, 'GlobalStackRouteNotImplemented');
  }
});

test('a metadata-only group says that nothing runs and refuses to return logs', async t => {
  const { call } = await fixture(t);
  assert.equal(capabilityForResourceType('Microsoft.ContainerInstance/containerGroups').id, 'container-instances');
  assert.equal((await call('PUT', `${groups}/cg-record`, groupBody([container('app')]))).status, 201);
  const read = await call('GET', `${groups}/cg-record`);
  assert.equal(read.body.properties.provisioningState, 'Succeeded');
  assert.equal(read.body.properties.instanceView.state, 'Pending');
  assert.equal(read.body.properties.containers[0].properties.instanceView, undefined);
  assert.equal(read.body.properties.instanceView.globalstack.runtime.mode, 'metadata-only');
  assert.match(read.body.properties.instanceView.globalstack.runtime.reason, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
  const logs = await call('GET', `${groups}/cg-record/containers/app/logs`);
  assert.equal(logs.status, 501);
  assert.equal(logs.body.content, undefined);
  assert.match(logs.body.error.message, /Container logs are not available for cg-record: Docker workloads are disabled/);
  assert.equal((await call('POST', `${groups}/cg-record/stop`)).status, 204);
  assert.equal((await call('GET', `${groups}/cg-record`)).body.properties.instanceView.state, 'Stopped');
  assert.equal((await call('POST', `${groups}/cg-record/start`)).status, 202);
  assert.equal((await call('GET', `${groups}/cg-record`)).body.properties.instanceView.state, 'Pending');
});

test('a template deployment creates a container group and removing the resource group removes it', async t => {
  const { call } = await fixture(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.ContainerInstance/containerGroups', apiVersion: captures.apiVersion, name: 'cg-template', location: '[resourceGroup().location]',
      properties: { osType: 'Linux', restartPolicy: 'Always', containers: [container('web', { ports: [{ port: 80, protocol: 'TCP' }], environmentVariables: [{ name: 'KEY', secureValue: 'template-secret' }] })],
        ipAddress: { type: 'Public', dnsNameLabel: 'template-label', ports: [{ port: 80, protocol: 'TCP' }] } } }],
    outputs: { fqdn: { type: 'string', value: "[reference(resourceId('Microsoft.ContainerInstance/containerGroups', 'cg-template')).ipAddress.fqdn]" } } };
  const deployment = `${group}/providers/Microsoft.Resources/deployments/aci`;
  let result = await call('PUT', deployment, { properties: { mode: 'Incremental', template } }, { apiVersion: '2022-09-01' });
  for (let attempt = 0; attempt < 50 && ['Accepted', 'Running'].includes(result.body?.properties?.provisioningState); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    result = await call('GET', deployment, undefined, { apiVersion: '2022-09-01' });
  }
  assert.equal(result.body.properties.provisioningState, 'Succeeded', JSON.stringify(result.body));
  assert.equal(result.body.properties.outputs.fqdn.value, `template-label.${captures.location}.azurecontainer.io`);
  assert.ok(!JSON.stringify(result.body).includes('template-secret'));
  assert.equal((await call('GET', `${groups}/cg-template`)).body.properties.restartPolicy, 'Always');
  assert.ok((await call('DELETE', group, undefined, { apiVersion: '2022-09-01' })).status < 300);
  assert.equal((await call('GET', `${groups}/cg-template`)).status, 404);
});

// A runtime that reports what a test tells it to, so state mapping and log slicing are checked without Docker.
function scriptedRuntime() {
  const state = { status: { state: 'unmanaged' }, logs: null, calls: [] };
  const step = name => (id, ...rest) => { state.calls.push([name, ...rest]); return Promise.resolve(); };
  return { state, ensure: step('ensure'), stop: step('stop'), restart: step('restart'), remove: step('remove'),
    status: async () => structuredClone(state.status), logs: async (id, options) => { state.calls.push(['logs', options]); return state.logs; } };
}

test('container state, exit codes and log slices follow the captured Azure shapes when a runtime reports them', async t => {
  const runtime = scriptedRuntime();
  const { call } = await fixture(t, { containerGroupRuntime: runtime });
  const captured = label => captures.steps.find(step => step.label === label);
  const once = captured('once-put');
  assert.equal((await call('PUT', `${groups}/cg-once`, once.body)).status, 201);
  assert.deepEqual(runtime.state.calls[0], ['ensure', { name: 'job', image, command: once.body.properties.containers[0].properties.command, env: {}, cpu: 0.5, memoryMb: 512, restartPolicy: 'Never' }]);

  runtime.state.status = { state: 'starting', error: null, container: null, events: [] };
  let read = (await call('GET', `${groups}/cg-once`)).body;
  assert.deepEqual([read.properties.provisioningState, read.properties.instanceView.state], ['Pending', 'Pending']);
  assert.deepEqual(read.properties.containers[0].properties.instanceView, { restartCount: 0, currentState: { state: 'Waiting', detailStatus: 'Waiting to run' } });
  const early = await call('GET', `${groups}/cg-once/containers/job/logs`);
  assert.deepEqual([early.status, early.body], [captured('min-logs-while-pending').status, { error: { code: 'ContainerGroupDeploymentNotReady', message: "The container group 'cg-once' is not ready for the operation." } }]);

  const finished = captured('once-get').response.properties.containers[0].properties.instanceView;
  const events = [{ name: 'Pulling', message: 'pulling image "example"', time: '2026-12-08T07:47:05.123Z' }, { name: 'Started', message: 'Started container', time: '2026-12-08T07:47:12.900Z' }];
  runtime.state.status = { state: 'running', error: null, events,
    container: { status: 'exited', exitCode: 0, startedAt: finished.currentState.startTime, finishedAt: finished.currentState.finishTime, restartCount: 0, ip: null } };
  read = (await call('GET', `${groups}/cg-once`)).body;
  assert.deepEqual([read.properties.provisioningState, read.properties.instanceView.state], ['Succeeded', 'Succeeded']);
  assert.deepEqual(read.properties.containers[0].properties.instanceView.currentState, finished.currentState);
  assert.deepEqual(read.properties.containers[0].properties.instanceView.events[1],
    { count: 1, firstTimestamp: '2026-12-08T07:47:12Z', lastTimestamp: '2026-12-08T07:47:12Z', name: 'Started', message: 'Started container', type: 'Normal' });
  assert.deepEqual(Object.keys(read.properties.containers[0].properties.instanceView.events[0]), Object.keys(finished.events[0]));

  const failed = captured('fail-get').response.properties;
  runtime.state.status.container = { ...runtime.state.status.container, exitCode: 3 };
  read = (await call('GET', `${groups}/cg-once`)).body;
  assert.equal(read.properties.instanceView.state, failed.instanceView.state);
  assert.deepEqual([read.properties.containers[0].properties.instanceView.currentState.exitCode, read.properties.containers[0].properties.instanceView.currentState.detailStatus],
    [failed.containers[0].properties.instanceView.currentState.exitCode, failed.containers[0].properties.instanceView.currentState.detailStatus]);

  // Every captured log read of the run-once group is reproduced from the full content the runtime returns.
  const stamped = captured('once-logs-timestamps').response.content;
  const logSteps = captures.steps.filter(step => /^once-logs/.test(step.label) && step.status === 200 && !/after-stop/.test(step.label));
  assert.ok(logSteps.length >= 7);
  for (const step of logSteps) {
    const timestamps = step.query?.timestamps === 'true';
    // Docker prints nine fractional digits where Azure prints seven.
    runtime.state.logs = timestamps ? stamped.replace(/(\.\d{7})Z /g, '$100Z ') : captured('once-logs').response.content;
    const result = await call('GET', `${groups}/cg-once/containers/job/logs`, undefined, { query: step.query });
    assert.deepEqual([result.status, result.body], [200, step.response], step.label);
    assert.deepEqual(runtime.state.calls.at(-1), ['logs', { timestamps }], step.label);
  }

  runtime.state.status = { state: 'running', error: null, events, container: { status: 'running', exitCode: 0, startedAt: '2026-12-08T07:47:12.552Z', finishedAt: null, restartCount: 2, ip: '172.18.0.2' } };
  read = (await call('GET', `${groups}/cg-once`)).body;
  assert.deepEqual(read.properties.containers[0].properties.instanceView.currentState, { state: 'Running', startTime: '2026-12-08T07:47:12.552Z', detailStatus: '' });
  assert.equal(read.properties.containers[0].properties.instanceView.restartCount, 2);
  assert.deepEqual(read.properties.instanceView.globalstack.runtime, { mode: 'container', state: 'running' });

  assert.equal((await call('POST', `${groups}/cg-once/stop`)).status, 204);
  runtime.state.status = { state: 'stopped', error: null, events, container: { status: 'exited', exitCode: 137, startedAt: '2026-12-08T07:47:12.552Z', finishedAt: '2026-12-08T07:48:00.000Z', restartCount: 0, ip: null } };
  read = (await call('GET', `${groups}/cg-once`)).body;
  const stopped = captured('min-get-after-stop').response.properties;
  assert.equal(read.properties.instanceView.state, stopped.instanceView.state);
  assert.deepEqual(Object.keys(read.properties.containers[0].properties.instanceView), Object.keys(stopped.containers[0].properties.instanceView));
  assert.deepEqual(read.properties.containers[0].properties.instanceView.currentState, { state: 'Terminated', finishTime: '2026-12-08T07:48:00.000Z', detailStatus: 'Container stopped per client request' });
  assert.deepEqual(read.properties.containers[0].properties.instanceView.previousState, { state: 'Running', startTime: '2026-12-08T07:47:12.552Z', detailStatus: '' });

  runtime.state.status = { state: 'failed', error: 'pull access denied', container: null, events: [] };
  assert.equal((await call('POST', `${groups}/cg-once/start`)).status, 202);
  read = (await call('GET', `${groups}/cg-once`)).body;
  assert.deepEqual([read.properties.provisioningState, read.properties.instanceView.state], ['Failed', 'Failed']);
  assert.deepEqual(read.properties.instanceView.globalstack.runtime, { mode: 'container', state: 'failed', error: 'pull access denied' });

  assert.equal((await call('DELETE', `${groups}/cg-once`)).status, 200);
  assert.deepEqual(runtime.state.calls.at(-1), ['remove']);
});

test('no container group runtime exists without the Docker opt-in, and a disabled runtime never calls Docker', async () => {
  const previous = process.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS;
  delete process.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS;
  try {
    const emulator = createEmulatorRuntime({ store: new ResourceStore() });
    assert.equal(emulator.containerGroupRuntime, null);
    await emulator.dispose?.();
  } finally {
    if (previous !== undefined) process.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS = previous;
  }
  const runtime = createContainerGroupRuntime({ dockerWorkloads: false, exec: () => { throw new Error('Docker must not be called while workloads are disabled'); } });
  await assert.rejects(runtime.ensure(`${groups}/cg-off`, { name: 'app', image, command: null, env: {}, cpu: 1, memoryMb: 512, restartPolicy: 'Always' }),
    error => error instanceof DockerWorkloadsDisabledError && /Azure container groups/.test(error.message));
  assert.equal((await runtime.status(`${groups}/cg-off`)).state, 'failed');
  await runtime.dispose();
});
