import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createDurableTaskSchedulerBackends } from '../../azure-data-plane/src/durable-task-scheduler.mjs';
import { createFunctionsRouterServer } from '../../azure-data-plane/src/functions-router.mjs';
import { minimumFreeDiskBytes, requireFreeDisk } from '../../azure-data-plane/src/docker-workloads.mjs';
import { checkBridgePolicy } from '../../azure-data-plane/src/bridge-policy.mjs';
import { createDockerAppServiceProvisioner } from '../../azure-data-plane/src/docker-app-service-provisioner.mjs';
import { createDefaultWorkloads, deployedBlobEndpointSettings, resolveLocalImage } from '../../azure-data-plane/src/default-workloads.mjs';

const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/rg-workloads`;
const imageId = `sha256:${'a'.repeat(64)}`;
const signal = new AbortController().signal;

// Stands in for the docker command: image inspect answers for known images, other calls are recorded.
function fakeDocker(known = {}) {
  const calls = [];
  const exec = async (command, args) => {
    assert.equal(command, 'docker');
    calls.push(args);
    if (args[0] === 'image' && args[1] === 'inspect') {
      if (!known[args[2]]) throw Object.assign(new Error('No such image'), { stderr: `Error: No such image: ${args[2]}` });
      return { stdout: `${known[args[2]]}\n` };
    }
    return { stdout: '' };
  };
  return { exec, calls };
}

function workloads({ known = { 'app:local': imageId }, runtime = { storageRouter: { account: () => null } } } = {}) {
  const docker = fakeDocker(known), made = [], reports = [];
  const factory = kind => options => { made.push({ kind, options }); return async input => ({ origin: 'http://127.0.0.1:1', dispose: async () => {}, input }); };
  const result = createDefaultWorkloads({ store: new ResourceStore(), identityService: {}, runtime: () => runtime, directory: '/workloads', dockerWorkloads: true,
    checkBridge: async () => {}, exec: docker.exec, report: message => reports.push(message),
    factories: { functions: factory('functions'), containerApps: factory('containerApps'), appService: factory('appService') } });
  return { ...result, docker, made, reports };
}

const containerApp = (overrides = {}) => ({ id: `${group}/providers/Microsoft.App/containerApps/api`, name: 'api', type: 'Microsoft.App/containerApps',
  properties: { configuration: { activeRevisionsMode: 'Single', ingress: { external: true, targetPort: 8080, transport: 'http' } },
    template: { containers: [{ name: 'api', image: 'app:local', resources: { cpu: 0.5, memory: '1Gi' },
      probes: [{ type: 'Readiness', httpGet: { path: '/healthz', port: 8080 } }], ...overrides }], scale: { minReplicas: 1, maxReplicas: 1 } } } });

test('no provisioners exist and Docker is not called unless Docker workloads are enabled', () => {
  const exec = () => { throw new Error('Docker must not be called while workloads are disabled'); };
  assert.equal(createDefaultWorkloads({ store: new ResourceStore(), identityService: {}, runtime: () => null, directory: null, dockerWorkloads: false, exec }), null);
});

test('an image reference resolves only to an image already in the local store', async () => {
  const docker = fakeDocker({ 'registry.example/team/app:1.0': imageId });
  assert.equal(await resolveLocalImage('registry.example/team/app:1.0', { exec: docker.exec, signal }), imageId);
  assert.deepEqual(docker.calls, [['image', 'inspect', 'registry.example/team/app:1.0', '--format', '{{.Id}}']]);
  await assert.rejects(resolveLocalImage('missing:1', { exec: docker.exec, signal }), /missing:1 is not in the local Docker image store\. GlobalStack does not pull images/);
  for (const reference of ['', undefined, '--privileged', 'app:1 --rm', 'app;id', '$(id)']) {
    await assert.rejects(resolveLocalImage(reference, { exec: docker.exec, signal }), /does not name a container image/, String(reference));
  }
  assert.equal(docker.calls.length, 2);
  assert.ok(docker.calls.every(args => !args.includes('pull')));
});

test('only settings that name a deployed blob account in the same subscription are served to the workload', () => {
  const accounts = { data: { resourceId: `${group}/providers/Microsoft.Storage/storageAccounts/data` },
    other: { resourceId: '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/other' } };
  const router = { account: name => accounts[name] ?? null };
  const settings = [{ name: 'BLOB_ENDPOINT', value: 'https://data.blob.core.windows.net/' }, { name: 'SECOND', value: 'https://data.blob.core.windows.net' },
    { name: 'OTHER_SUBSCRIPTION', value: 'https://other.blob.core.windows.net/' }, { name: 'NOT_DEPLOYED', value: 'https://absent.blob.core.windows.net/' },
    { name: 'lower_case', value: 'https://data.blob.core.windows.net/' }, { name: 'WITH_PATH', value: 'https://data.blob.core.windows.net/container' },
    { name: 'SECRET_REF', secretRef: 'x' }];
  assert.deepEqual(deployedBlobEndpointSettings(settings, { router, resourceId: `${group}/providers/Microsoft.Web/sites/app` }), ['BLOB_ENDPOINT', 'SECOND']);
});

test('a Function App runs the image its site config names', async () => {
  const { nativeFunctionsProvisioner, made, docker } = workloads();
  const resource = { id: `${group}/providers/Microsoft.Web/sites/fn`, name: 'fn', kind: 'functionapp,linux,container',
    properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local', appSettings: [] } } };
  const worker = await nativeFunctionsProvisioner({ resource, signal });
  assert.equal(worker.input.resource, resource);
  assert.equal(made.length, 1);
  assert.equal(made[0].kind, 'functions');
  assert.deepEqual([...made[0].options.images], [['app:local', imageId]]);
  assert.equal(made[0].options.directory, '/workloads/functions');
  assert.equal(made[0].options.dockerWorkloads, true);
  assert.equal(typeof made[0].options.preparePlatform, 'function');
  assert.deepEqual(docker.calls, [['image', 'inspect', 'app:local', '--format', '{{.Id}}']]);
});

test('a missing image fails the start with a reported reason and starts nothing', async () => {
  const { nativeFunctionsProvisioner, nativeContainerAppProvisioner, appServiceProvisioner, made, reports } = workloads({ known: {} });
  const site = kind => ({ id: `${group}/providers/Microsoft.Web/sites/site`, name: 'site', kind, properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local' } } });
  await assert.rejects(nativeFunctionsProvisioner({ resource: site('functionapp,linux,container'), signal }), /not in the local Docker image store/);
  await assert.rejects(nativeContainerAppProvisioner({ resource: containerApp(), signal }), /not in the local Docker image store/);
  await assert.rejects(appServiceProvisioner({ resource: site('app,linux,container'), content: null, signal }), /not in the local Docker image store/);
  assert.equal(made.length, 0);
  assert.equal(reports.length, 3);
  assert.match(reports[0], /^\[globalstack\] Function App \/subscriptions\/.*\/sites\/site was not started: The image app:local is not in the local Docker image store/);
});

test('a Container App runs its image, and an unsupported template is refused with its reason', async () => {
  const { nativeContainerAppProvisioner, made, reports } = workloads();
  await nativeContainerAppProvisioner({ resource: containerApp(), signal });
  assert.equal(made[0].kind, 'containerApps');
  assert.deepEqual([...made[0].options.images], [['app:local', imageId]]);
  assert.equal(made[0].options.directory, '/workloads/container-apps');
  assert.equal(typeof made[0].options.preparePlatform, 'function');
  await assert.rejects(nativeContainerAppProvisioner({ resource: containerApp({ probes: [] }), signal }), /An HTTP readiness probe is required/);
  await assert.rejects(nativeContainerAppProvisioner({ resource: containerApp({ command: ['sh'] }), signal }), /Container command and volume overrides are not implemented/);
  assert.equal(made.length, 1);
  assert.equal(reports.length, 2);
});

test('a container web app runs on an isolated network that is removed with it', async () => {
  const { appServiceProvisioner, made, docker } = workloads();
  const resource = { id: `${group}/providers/Microsoft.Web/sites/web`, name: 'web', kind: 'app,linux,container',
    properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local' } } };
  await appServiceProvisioner({ resource, content: null, signal });
  assert.equal(made[0].kind, 'appService');
  assert.deepEqual([...made[0].options.images], [['app:local', imageId]]);
  const platform = await made[0].options.preparePlatform({ resource, signal });
  assert.match(platform.network, /^gs-appsvc-net-[a-f0-9-]{36}$/);
  const create = docker.calls.find(args => args[0] === 'network' && args[1] === 'create');
  assert.ok(create.includes('--internal') && create.includes('globalstack.managed=app-service') && create.some(value => value.startsWith('globalstack.owner=')));
  assert.equal(create.at(-1), platform.network);
  await platform.dispose();
  assert.deepEqual(docker.calls.at(-1), ['network', 'rm', platform.network]);
});

test('a web app that cannot run locally is refused before Docker is called', async () => {
  const { appServiceProvisioner, made, docker } = workloads();
  const windows = { id: `${group}/providers/Microsoft.Web/sites/win`, name: 'win', kind: 'app', properties: { siteConfig: {} } };
  await assert.rejects(appServiceProvisioner({ resource: windows, content: null, signal }), /App Service worker provisioning failed: Windows web apps are stored as records only/);
  assert.equal(made.length, 0);
  assert.equal(docker.calls.length, 0);
});

test('the free disk floor comes from GLOBALSTACK_MIN_FREE_DISK_GIB and defaults to 2 GiB', async () => {
  assert.equal(minimumFreeDiskBytes({}), 2 * 1024 ** 3);
  assert.equal(minimumFreeDiskBytes({ GLOBALSTACK_MIN_FREE_DISK_GIB: '' }), 2 * 1024 ** 3);
  assert.equal(minimumFreeDiskBytes({ GLOBALSTACK_MIN_FREE_DISK_GIB: '40' }), 40 * 1024 ** 3);
  assert.equal(minimumFreeDiskBytes({ GLOBALSTACK_MIN_FREE_DISK_GIB: '0.5' }), 2 ** 29);
  assert.equal(minimumFreeDiskBytes({ GLOBALSTACK_MIN_FREE_DISK_GIB: '0' }), 0);
  for (const value of ['-1', 'ten', '2GiB', 'NaN', 'Infinity']) {
    assert.throws(() => minimumFreeDiskBytes({ GLOBALSTACK_MIN_FREE_DISK_GIB: value }), new RegExp(`GLOBALSTACK_MIN_FREE_DISK_GIB must be a non-negative number of GiB, but it is "${value}"`));
  }
  const statfs = async () => ({ bavail: 3 * 1024 ** 3 / 4096, bsize: 4096 });
  await requireFreeDisk('/any', { statfs, minimumFreeBytes: 3 * 1024 ** 3 });
  await requireFreeDisk('/any', { statfs: () => { throw new Error('A zero floor must not read the disk'); }, minimumFreeBytes: 0 });
  await assert.rejects(requireFreeDisk('/any', { statfs, minimumFreeBytes: 40 * 1024 ** 3 }),
    { code: 'InsufficientFreeDisk', message: 'Not enough free disk to start a container: 3.0 GiB free, 40.0 GiB required. Free some space or lower GLOBALSTACK_MIN_FREE_DISK_GIB.' });
});

test('a start refused for free disk reports how much is free, how much is required and the variable', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-default-workloads-'));
  const previous = process.env.GLOBALSTACK_MIN_FREE_DISK_GIB;
  process.env.GLOBALSTACK_MIN_FREE_DISK_GIB = '1000000000';
  t.after(async () => {
    if (previous === undefined) delete process.env.GLOBALSTACK_MIN_FREE_DISK_GIB; else process.env.GLOBALSTACK_MIN_FREE_DISK_GIB = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const docker = fakeDocker({ 'app:local': imageId }), reports = [];
  // The real provisioners: the disk check comes before any container or network is created.
  const provisioners = createDefaultWorkloads({ store: new ResourceStore(), identityService: {}, runtime: () => ({ storageRouter: { account: () => null } }), directory,
    dockerWorkloads: true, exec: docker.exec, report: message => reports.push(message) });
  const site = (name, kind) => ({ id: `${group}/providers/Microsoft.Web/sites/${name}`, name, kind, properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local', appSettings: [] } } });
  const reason = /Not enough free disk to start a container: \d+\.\d GiB free, 1000000000\.0 GiB required\. Free some space or lower GLOBALSTACK_MIN_FREE_DISK_GIB\./;
  await assert.rejects(provisioners.nativeFunctionsProvisioner({ resource: site('fn', 'functionapp,linux,container'), signal }), reason);
  await assert.rejects(provisioners.nativeContainerAppProvisioner({ resource: containerApp(), signal }), reason);
  await assert.rejects(provisioners.appServiceProvisioner({ resource: site('web', 'app,linux,container'), content: null, signal }), reason);
  assert.equal(reports.length, 3);
  for (const [index, label] of ['Function App', 'Container App', 'Web app'].entries()) {
    assert.ok(reports[index].startsWith(`[globalstack] ${label} `), reports[index]);
    assert.match(reports[index], reason);
  }
  assert.ok(docker.calls.every(args => args[0] === 'image' && args[1] === 'inspect'), JSON.stringify(docker.calls));
});

test('a web app refused by the host policy names it, and Docker errors stay hidden', { skip: process.platform !== 'linux' && 'the host policy needs Linux' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-default-workloads-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resource = { id: `${group}/providers/Microsoft.Web/sites/web`, name: 'web', kind: 'app,linux,container', properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local' } } };
  for (const [failing, reason] of [['-s', /^App Service worker provisioning failed: Managed .*policy/], ['info', /^App Service worker provisioning failed$/]]) {
    const { exec } = fakeDocker({ 'app:local': imageId, [imageId]: imageId });
    const reports = [], execute = async (_file, args) => {
      if (args.includes(failing)) throw new Error('Command failed: private-output');
      return { stdout: args[0] === 'context' ? 'unix:///var/run/docker.sock' : hostname() };
    };
    const { appServiceProvisioner } = createDefaultWorkloads({ store: new ResourceStore(), identityService: {}, runtime: () => null, directory, dockerWorkloads: true,
      checkBridge: () => checkBridgePolicy({ env: {}, execute }), exec, factories: { appService: options => createDockerAppServiceProvisioner({ ...options, exec }) }, report: message => reports.push(message) });
    await assert.rejects(appServiceProvisioner({ resource, content: null, signal }), { message: reason });
    assert.equal(reports.length, 1);
    assert.match(reports[0].split(' was not started: ')[1], reason);
  }
});

test('without Docker workloads a container Function App still answers that it has no worker', async t => {
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store, ...createDefaultWorkloads({ store, identityService: {}, runtime: () => runtime, directory: null, dockerWorkloads: false }) });
  assert.equal(runtime.nativeFunctionsLifecycle, null);
  assert.equal(runtime.appServiceLifecycle, null);
  assert.equal(runtime.containerAppRouter.lifecycle, null);
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, functionsRouter: runtime.functionsRouter });
  const functions = createFunctionsRouterServer(runtime.functionsRouter);
  for (const server of [arm, functions]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const server of [arm, functions]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await runtime.dispose?.();
  });
  const call = (port, method, path, body, host) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { authorization: 'Bearer globalstack-local-token', ...(host ? { host } : {}),
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal((await call(arm.address().port, 'PUT', `${group}?api-version=2021-04-01`, { location: 'eastus' })).status, 201);
  const created = await call(arm.address().port, 'PUT', `${group}/providers/Microsoft.Web/sites/gs-fn-off?api-version=2024-11-01`, { location: 'eastus', kind: 'functionapp,linux,container',
    properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local' } } });
  assert.ok(created.status < 300, JSON.stringify(created.body));
  const answer = await call(functions.address().port, 'GET', '/api/hello', undefined, 'gs-fn-off.azurewebsites.net');
  assert.equal(answer.status, 503);
  assert.equal(answer.body.error.code, 'NativeFunctionsWorkerNotProvisioned');
});

test('a failed worker restart keeps its scheduler until the app stops using a container', async t => {
  const store = new ResourceStore();
  const schedulerId = `${group}/providers/Microsoft.DurableTask/schedulers/tickets`.toLowerCase();
  const hub = `${schedulerId}/taskhubs/support`;
  store.resources.set(schedulerId, { type: 'Microsoft.DurableTask/schedulers' });
  store.resources.set(hub, { type: 'Microsoft.DurableTask/schedulers/taskHubs' });
  let stops = 0;
  const manager = createDurableTaskSchedulerBackends({ store, start: async () => ({ dispose: async () => stops++ }) });
  t.after(() => manager.dispose());
  const workloads = createDefaultWorkloads({ store, schedulerBackends: manager, directory: '/workloads', dockerWorkloads: true,
    exec: fakeDocker().exec, runtime: () => runtime, report: () => {} });
  const runtime = createEmulatorRuntime({ store, removeSchedulerResource: workloads.removeSchedulerResource });
  t.after(() => runtime.dispose());
  for (const [index, kind, linuxFxVersion] of [[1, 'functionapp,linux', 'NODE|22'], [2, 'app,linux', 'DOCKER|app:local']]) {
    const id = `${group}/providers/Microsoft.Web/sites/fn${index}`.toLowerCase();
    const resource = { id, name: `fn${index}`, type: 'Microsoft.Web/sites', kind: 'functionapp,linux,container',
      properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:local' } } };
    const sync = async () => {
      store.resources.set(id, resource);
      await runtime.syncResource({ store, resourceType: resource.type, resource });
    };
    store.resources.set(id, resource);
    await manager.acquire({ appId: id, schedulerId, taskHub: 'support' });
    await assert.rejects(workloads.nativeFunctionsProvisioner({ resource, signal }), /not in the local Docker image store/);
    await sync();
    assert.equal(stops, index - 1);
    resource.kind = kind;
    resource.properties.siteConfig.linuxFxVersion = linuxFxVersion;
    await sync();
    assert.equal(stops, index);
  }
});
