import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createManagedIdentityService } from '../../azure-data-plane/src/managed-identity-service.mjs';
import { createDockerFunctionsProvisioner } from '../../azure-data-plane/src/docker-functions-provisioner.mjs';
import { checkBridgePolicy } from '../../azure-data-plane/src/bridge-policy.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from '../../azure-data-plane/src/workload-owner.mjs';
import { createFunctionsRouter } from '../../azure-data-plane/src/functions-router.mjs';
import { createDurableTaskSchedulerBackend, createDurableTaskSchedulerGateway, durableTaskDataContributorRole,
  durableTaskSchedulerAudiences, resolveNativeDurableTaskSchedulerEndpoints, rewriteDurableTaskSchedulerConnectionString } from '../../azure-data-plane/src/durable-task-scheduler.mjs';

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL('../../../fixtures/agent-functions-app/', import.meta.url));
const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/agents`;
const schedulerId = `${group}/providers/Microsoft.DurableTask/schedulers/tickets`;
const siteId = `${group}/providers/Microsoft.Web/sites/support-orchestrator`;
const identityId = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/orchestrator`;
const principalId = '22222222-2222-4222-8222-222222222222', clientId = '44444444-4444-4444-8444-444444444444';

function put(store, id, type, body) { store.resources.set(id.toLowerCase(), { id, type, name: id.split('/').at(-1), ...body }); }

function callFunctions(server, method, path, body, headers = {}) {
  return new Promise((done, fail) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path, signal: AbortSignal.timeout(10000),
      headers: { host: 'support-orchestrator.azurewebsites.net', ...headers,
        ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) } }, res => {
      let size = 0;
      const chunks = [];
      res.on('error', fail);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 512 * 1024) req.destroy(new Error('Functions response exceeded the test limit.'));
        else chunks.push(chunk);
      });
      res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', fail);
    req.end(payload);
  });
}

async function waitForFunctions(call) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const { status, text } = await call('GET', '/admin/functions');
    if (status === 200) {
      const functions = JSON.parse(text);
      if (Array.isArray(functions) && ['startApproval', 'approvalDecision', 'approvalOrchestrator', 'recordStep']
        .every(name => functions.some(item => item.name === name))) return;
    }
    await new Promise(done => setTimeout(done, 500));
  }
  throw new Error('The approval functions were not indexed before the deadline.');
}

const owned = async (kind, surface, filters = []) => (await exec('docker', [
  ...(kind === 'container' ? ['ps', '-aq'] : ['network', 'ls', '-q']),
  '--filter', `label=globalstack.managed=${surface}`, '--filter', `label=${workloadOwnerArgs()[1]}`, ...filters,
], { timeout: 5000, maxBuffer: 16384 })).stdout.trim();

async function logTail(name) {
  if (!/^[a-z0-9-]+$/.test(name)) return 'Container identification unavailable.';
  try {
    const { stdout, stderr } = await exec('docker', ['logs', '--tail', '40', name], { timeout: 5000, maxBuffer: 65536 });
    // Container output can contain credentials in any field. Publish only fixed diagnostic phrases.
    const diagnostic = /\b(?:Executing|Executed|Succeeded|Failed|Error|Warning|Critical|Unavailable|Unauthenticated|PermissionDenied|DeadlineExceeded|NotFound|Internal|Unknown|RpcException|AuthenticationFailedException|CredentialUnavailableException|HttpRequestException|SocketException|connection refused|connection timed out|certificate verify failed|SSL connection could not be established|no job functions found|worker process started|host started|startApproval|approvalDecision|approvalOrchestrator|recordStep|task hub|managed identity|gRPC|TLS)\b/gi;
    return [stdout, stderr].flatMap(stream => stream.trimEnd().split('\n').filter(Boolean)).slice(-40)
      .map(line => [...new Set((line.match(diagnostic) ?? []).map(value => value.toLowerCase()))].join(' ') || '[redacted]').join('\n') || 'Empty log.';
  } catch { return 'Log unavailable.'; }
}

async function withStartLogs(engine, run) {
  try { return await run(); }
  catch (error) {
    const worker = () => owned('container', 'functions', ['--filter', `label=globalstack.resource-id=${siteId.toLowerCase()}`]);
    const [workerLog, engineLog] = await Promise.all([Promise.resolve().then(worker).then(logTail).catch(() => 'Log unavailable.'),
      Promise.resolve().then(engine).then(logTail).catch(() => 'Log unavailable.')]);
    const status = Number.isInteger(error.actual) && error.actual >= 100 && error.actual <= 599 ? ` HTTP status ${error.actual}.` : '';
    throw new Error(`Approval request or readiness check failed.${status}\nWorker log:\n${workerLog}\nEngine log:\n${engineLog}`);
  }
}

test('a native Functions host on the azureManaged provider survives a worker restart while waiting for an external event', {
  skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 600000 }, async t => {
  const space = await statfs(tmpdir());
  assert.ok(space.bavail * space.bsize >= 40 * 1024 ** 3, 'Keep at least 40 GiB free');
  await exec('docker', ['build', '-q', '-t', 'ghcr.io/haawklabs/globalstack/agent-functions-fixture:local', fixture], { timeout: 300000 });
  const image = (await exec('docker', ['image', 'inspect', 'ghcr.io/haawklabs/globalstack/agent-functions-fixture:local', '--format', '{{.Id}}'])).stdout.trim();
  const directory = await mkdtemp(join(tmpdir(), 'gs-dts-docker-'));
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {}); await rm(directory, { recursive: true, force: true }); });

  const store = new ResourceStore();
  put(store, schedulerId, 'Microsoft.DurableTask/schedulers', { properties: { endpoint: 'https://tickets.westus2.durabletask.io' } });
  put(store, `${schedulerId}/taskHubs/support`, 'Microsoft.DurableTask/schedulers/taskHubs', { properties: {} });
  put(store, identityId, 'Microsoft.ManagedIdentity/userAssignedIdentities', { properties: { principalId, clientId, tenantId: sub } });
  put(store, `${schedulerId}/providers/Microsoft.Authorization/roleAssignments/dts`, 'Microsoft.Authorization/roleAssignments', { properties: {
    scope: schedulerId, principalId, roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${durableTaskDataContributorRole}` } });
  const appSettings = [{ name: 'AzureWebJobsSecretStorageType', value: 'files' }, { name: 'TASKHUB_NAME', value: 'support' },
    { name: 'DURABLE_TASK_SCHEDULER_CONNECTION_STRING', value: `Endpoint=https://tickets.westus2.durabletask.io;Authentication=ManagedIdentity;ClientID=${clientId}` }];
  put(store, siteId, 'Microsoft.Web/sites', { kind: 'functionapp,linux,container',
    identity: { type: 'UserAssigned', userAssignedIdentities: { [identityId]: {} } },
    properties: { siteConfig: { linuxFxVersion: `DOCKER|agent-fixture@${image}`, appSettings } } });

  const identity = await createManagedIdentityService({ store, tenantId: sub, subscriptionIds: [sub], audiences: [...durableTaskSchedulerAudiences] });
  cleanups.push(async () => identity.dispose());
  const backend = await createDurableTaskSchedulerBackend({ taskHubs: ['support'], directory });
  cleanups.push(() => backend.dispose());
  const observed = [];
  const preparePlatform = async ({ resource, directory: work }) => {
    const settings = Object.fromEntries(resource.properties.siteConfig.appSettings.map(item => [item.name, item.value]));
    const [scheduler] = resolveNativeDurableTaskSchedulerEndpoints({ settings, names: ['DURABLE_TASK_SCHEDULER_CONNECTION_STRING'], store, subscriptionId: sub });
    const network = `gs-dts-fn-${Math.random().toString(16).slice(2, 10)}`;
    await checkBridgePolicy({ platform: true });
    await exec('docker', ['network', 'create', ...internalBridgeArgs({ platform: true }), '--label', 'globalstack.managed=functions',
      ...workloadOwnerArgs(), network], { timeout: 15000 });
    const bridge = JSON.parse((await exec('docker', ['network', 'inspect', network], { timeout: 10000 })).stdout)[0];
    assert.match(bridge.Options['com.docker.network.bridge.name'], /^gsw-a-[a-f0-9]{9}$/);
    const gateway = bridge.IPAM.Config[0].Gateway;
    const binding = identity.bind(resource.id);
    const identityServer = createServer(binding.handler);
    await new Promise(done => identityServer.listen(0, gateway, done));
    const certificate = join(work, 'ca.pem'), keyFile = join(work, 'key.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certificate, '-days', '1',
      '-subj', '/CN=dts', '-addext', `subjectAltName=DNS:${scheduler.hostname}`]);
    const dts = await createDurableTaskSchedulerGateway({ store, trusts: [identity.trust], schedulerId: scheduler.schedulerId,
      tls: { key: await readFile(keyFile), cert: await readFile(certificate) }, host: gateway, upstream: backend.upstream, observe: event => observed.push(event) });
    return { network, mounts: [`${certificate}:/globalstack-platform-ca.pem:ro`], extraHosts: [`${scheduler.hostname}:${gateway}`],
      env: { IDENTITY_ENDPOINT: `http://${gateway}:${identityServer.address().port}/MSI/token`, IDENTITY_HEADER: binding.identityHeader,
        SSL_CERT_FILE: '/globalstack-platform-ca.pem', WEBSITE_HOSTNAME: 'support-orchestrator.azurewebsites.net',
        DURABLE_TASK_SCHEDULER_CONNECTION_STRING: rewriteDurableTaskSchedulerConnectionString(settings.DURABLE_TASK_SCHEDULER_CONNECTION_STRING, dts.port) },
      async dispose() {
        binding.revoke(); await dts.dispose();
        identityServer.closeAllConnections(); await new Promise(done => identityServer.close(done));
        await exec('docker', ['network', 'rm', network]);
      } };
  };
  const provision = createDockerFunctionsProvisioner({ images: new Map([[`agent-fixture@${image}`, image]]),
    directory: resolve(directory, 'workers'), preparePlatform, startupTimeoutMs: 120000 });
  const resource = store.resources.get(siteId.toLowerCase());
  let worker = await provision({ resource, signal: AbortSignal.timeout(180000) });
  cleanups.push(() => worker.dispose());

  const router = createFunctionsRouter({ nativeWorkers: [] });
  const front = createServer(router.handler());
  await new Promise(done => front.listen(0, '127.0.0.1', done));
  cleanups.push(async () => { front.closeAllConnections(); await new Promise(done => front.close(done)); });
  const bindWorker = () => {
    router.nativeWorkers.set(siteId.toLowerCase(), { origin: worker.origin, masterKeyFile: worker.masterKeyFile });
    router.registerApp({ appName: 'support-orchestrator', resourceId: siteId });
  };
  bindWorker();
  const keys = async () => (await router.readNativeHostKeys(siteId)).body;
  const call = (method, path, body, headers) => callFunctions(front, method, path, body, headers);
  const poll = async (instanceId, expected) => {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const response = await call('GET', `/api/approvals/${instanceId}`, undefined, { 'x-functions-key': (await keys()).masterKey });
      if (response.status === 200 && JSON.parse(response.text).runtimeStatus === expected) return JSON.parse(response.text);
      await new Promise(done => setTimeout(done, 1000));
    }
    assert.fail(`Instance ${instanceId} did not reach ${expected}`);
  };

  const started = await withStartLogs(() => backend.name, async () => {
    const headers = { 'x-functions-key': (await keys()).masterKey };
    await waitForFunctions((method, path) => call(method, path, undefined, headers));
    const result = await call('POST', '/api/tickets/T-100/approval', {}, headers);
    assert.equal(result.status, 202);
    return result;
  });
  const { instanceId } = JSON.parse(started.text);
  await poll(instanceId, 'Running');

  const mcpKey = (await keys()).systemKeys.mcp_extension;
  assert.ok(mcpKey);
  assert.equal((await call('POST', '/runtime/webhooks/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { accept: 'application/json, text/event-stream' })).status, 401);
  const listed = await call('POST', '/runtime/webhooks/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { accept: 'application/json, text/event-stream', 'x-functions-key': mcpKey });
  assert.equal(listed.status, 200);
  const tools = JSON.parse(/^data: (.+)$/m.exec(listed.text)[1]).result.tools;
  assert.deepEqual(tools.map(tool => tool.name), ['lookup_customer']);
  assert.deepEqual(tools[0].inputSchema.required, ['customerId']);

  await worker.dispose();
  worker = await provision({ resource, signal: AbortSignal.timeout(180000) });
  bindWorker();
  const raised = await call('POST', `/api/approvals/${instanceId}`, { approved: true }, { 'x-functions-key': (await keys()).masterKey });
  assert.equal(raised.status, 202, raised.text);
  const completed = await poll(instanceId, 'Completed');
  assert.deepEqual(completed.output, { proposal: 'T-100:propose', decision: { approved: true }, result: 'T-100:act' });
  assert.ok(observed.some(event => event.outcome === 'ok'));
  assert.ok(observed.every(event => event.outcome === 'ok'), 'The worker reached the scheduler only with an authorized managed identity');
});

test('ARM deployed Functions use the default scheduler and lose access when the role is deleted', {
  skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 600000 }, async t => {
  const { createWorld } = await import('../../../apps/emulator/world.mjs');
  const space = await statfs(tmpdir());
  assert.ok(space.bavail * space.bsize >= 40 * 1024 ** 3, 'Keep at least 40 GiB free');
  const image = 'gs-agent-functions-arm:test';
  await exec('docker', ['build', '-q', '-t', image, fixture], { timeout: 300000 });
  const directory = await mkdtemp(join(tmpdir(), 'gs-dts-arm-'));
  const env = { ...process.env, GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' };
  const world = await createWorld({ env, workloadDirectory: directory });
  const { arm, functions } = world.servers;
  const ownedScheduler = kind => owned(kind, 'durable-task-scheduler');
  t.after(async () => {
    try { await world.dispose(); }
    finally {
      for (const server of [arm, functions]) {
        server.closeAllConnections();
        await new Promise(done => server.close(done));
      }
      await rm(directory, { recursive: true, force: true });
    }
    assert.equal(await ownedScheduler('container'), '');
    assert.equal(await ownedScheduler('network'), '');
  });
  for (const server of [arm, functions]) {
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  }
  async function send(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${arm.address().port}${path}`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data };
  }
  async function manage(method, id, version, body) {
    const result = await send(method, `${id}?api-version=${version}`, body);
    assert.ok(result.status < 300, `${method} ${id} returned ${result.status}`);
    return result.data;
  }
  const put = (...args) => manage('PUT', ...args);
  const location = 'westus2', siteVersion = '2024-11-01';
  await put(group, '2021-04-01', { location });
  const scheduler = await put(schedulerId, '2025-11-01', { location, properties: { sku: { name: 'Consumption' }, ipAllowlist: ['0.0.0.0/0'] } });
  const hub = `${schedulerId}/taskHubs/support`;
  await put(hub, '2025-11-01', { properties: {} });
  const identity = await put(identityId, '2023-01-31', { location });
  const { principalId, clientId } = identity.properties;
  const storage = `${group}/providers/Microsoft.Storage/storageAccounts/gsdtshost`;
  await put(storage, '2023-05-01', { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { allowSharedKeyAccess: false } });
  let assignment = 0;
  async function grant(scope, role) {
    const id = `${scope}/providers/Microsoft.Authorization/roleAssignments/00000000-0000-4000-8000-00000000000${++assignment}`;
    await put(id, '2022-04-01', { properties: { principalId, principalType: 'ServicePrincipal',
      roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}` } });
    return id;
  }
  await grant(storage, 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b');
  const access = await grant(hub, durableTaskDataContributorRole);
  await put(siteId, siteVersion, { location, kind: 'functionapp,linux,container',
    identity: { type: 'UserAssigned', userAssignedIdentities: { [identity.id]: {} } },
    properties: { siteConfig: { linuxFxVersion: `DOCKER|${image}`, appSettings: Object.entries({
      AzureWebJobsSecretStorageType: 'files', AzureWebJobsStorage__accountName: 'gsdtshost',
      AzureWebJobsStorage__credential: 'managedidentity', AzureWebJobsStorage__clientId: clientId, TASKHUB_NAME: 'support',
      DURABLE_TASK_SCHEDULER_CONNECTION_STRING: `Endpoint=${scheduler.properties.endpoint};Authentication=ManagedIdentity;ClientID=${clientId}`,
    }).map(([name, value]) => ({ name, value })) } } });

  async function ready() {
    const lifecycle = world.runtime.nativeFunctionsLifecycle;
    await lifecycle.settled(siteId, () => false);
    assert.equal(lifecycle.status(siteId), 'running', lifecycle.error(siteId));
    const keys = await world.runtime.functionsRouter.readNativeHostKeys(siteId);
    assert.equal(keys.status, 200);
    return keys.body.masterKey;
  }
  const withLogs = run => withStartLogs(() => ownedScheduler('container'), run);
  let key;
  const call = async (method, path, body) => {
    const result = await callFunctions(functions, method, path, body, { 'x-functions-key': key });
    let data;
    try { data = JSON.parse(result.text); } catch { data = result.text; }
    return { ...result, data };
  };
  const waitUntilReady = async () => {
    key = await ready();
    await waitForFunctions(call);
  };
  const start = (ticket, status) => withLogs(async () => {
    const result = await call('POST', `/api/tickets/${ticket}/approval`, {});
    assert.equal(result.status, status);
    return result;
  });
  await withLogs(waitUntilReady);
  const started = await start('T-1325', 202);
  const path = `/api/approvals/${started.data.instanceId}`;
  async function poll(status) {
    for (let attempt = 0; attempt < 90; attempt++) {
      const result = await call('GET', path);
      if (result.status === 200 && result.data.runtimeStatus === status) return result.data;
      await new Promise(done => setTimeout(done, 1000));
    }
    assert.fail(`The orchestration did not reach ${status}.`);
  }
  await poll('Running');
  const engine = await ownedScheduler('container');
  assert.match(engine, /^[a-f0-9]+$/);
  const workerKeyFile = () => world.runtime.functionsRouter.nativeWorkers.get(siteId.toLowerCase()).masterKeyFile;
  const previousWorker = workerKeyFile();
  await manage('POST', `${siteId}/restart`, siteVersion);
  await withLogs(waitUntilReady);
  assert.notEqual(workerKeyFile(), previousWorker);
  assert.equal(await ownedScheduler('container'), engine);
  assert.equal((await call('POST', path, { approved: true })).status, 202);
  assert.deepEqual((await poll('Completed')).output, { proposal: 'T-1325:propose', decision: { approved: true }, result: 'T-1325:act' });
  await manage('DELETE', access, '2022-04-01');
  await start('T-refused', 500);
  await grant(hub, durableTaskDataContributorRole);
  await start('T-allowed', 202);
});
