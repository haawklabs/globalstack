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
    await exec('docker', ['network', 'create', '--internal', '--label', 'globalstack.managed=functions', network]);
    const gateway = JSON.parse((await exec('docker', ['network', 'inspect', network])).stdout)[0].IPAM.Config[0].Gateway;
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
  const call = (method, path, body, headers = {}) => new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port: front.address().port, method, path,
      headers: { host: 'support-orchestrator.azurewebsites.net', 'content-type': 'application/json', ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', fail); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const poll = async (instanceId, expected) => {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const response = await call('GET', `/api/approvals/${instanceId}`, undefined, { 'x-functions-key': (await keys()).masterKey });
      if (response.status === 200 && JSON.parse(response.text).runtimeStatus === expected) return JSON.parse(response.text);
      await new Promise(done => setTimeout(done, 1000));
    }
    assert.fail(`Instance ${instanceId} did not reach ${expected}`);
  };

  const started = await call('POST', '/api/tickets/T-100/approval', {}, { 'x-functions-key': (await keys()).masterKey });
  assert.equal(started.status, 202, started.text);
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
