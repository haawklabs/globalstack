import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createKubernetesRouterServer } from '../../azure-data-plane/src/kubernetes-router.mjs';
import { clusterImageFor, createAksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from '../../azure-data-plane/src/docker-workloads.mjs';
import { createDockerFunctionsProvisioner } from '../../azure-data-plane/src/docker-functions-provisioner.mjs';
import { createDockerContainerAppProvisioner } from '../../azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createIsolatedServiceBusBackend } from '../../azure-data-plane/src/isolated-service-bus-backend.mjs';
import { createNativeFunctionsPlatform } from '../../azure-data-plane/src/native-functions-platform.mjs';

delete process.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS;

const subscriptionPath = '/subscriptions/00000000-0000-0000-0000-000000000000';
const clusterPath = `${subscriptionPath}/resourceGroups/rg-aks-gate/providers/Microsoft.ContainerService/managedClusters/aks-gate`;

function send(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, path, method, headers: {
      authorization: 'Bearer globalstack-local-token',
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      ...headers,
    } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function refusingDocker() {
  return new Proxy({}, { get: () => () => { throw new Error('Docker must not be called while workloads are disabled'); } });
}

test('Docker workloads are enabled only by an explicit opt-in value', () => {
  assert.equal(dockerWorkloadsEnabled({}), false);
  assert.equal(dockerWorkloadsEnabled({ GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '0' }), false);
  assert.equal(dockerWorkloadsEnabled({ GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: 'yes' }), false);
  assert.equal(dockerWorkloadsEnabled({ GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' }), true);
  assert.equal(dockerWorkloadsEnabled({ GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: 'true' }), true);
});

test('k3s image tags are built only from plain Kubernetes versions', () => {
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.29.2' } }), 'rancher/k3s:v1.29.2-k3s1');
  assert.equal(clusterImageFor({ properties: { currentKubernetesVersion: '1.30.10' } }), 'rancher/k3s:v1.30.10-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.29' } }), 'rancher/k3s:v1.29.2-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.31' } }), 'rancher/k3s:v1.31.6-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.33' } }), 'rancher/k3s:v1.33.13-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.34' } }), 'rancher/k3s:v1.34.13-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.35' } }), 'rancher/k3s:v1.35.12-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.36' } }), 'rancher/k3s:v1.36.8-k3s1');
  assert.equal(clusterImageFor({ properties: { kubernetesVersion: '1.37' } }), 'rancher/k3s:v1.37.4-k3s1');
  for (const version of ['1.99', '1.29.', '2.0.0', '1.29.2-k3s1@sha256:00', '1.29.2 --privileged', '../1.29.2', '1.29.2/evil', 'latest']) {
    assert.throws(() => clusterImageFor({ properties: { kubernetesVersion: version } }), /not supported by the local AKS runtime/, version);
  }
});

test('AKS resources stay metadata-only without the Docker opt-in', async t => {
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  runtime.kubernetesRouter.clusterManager.docker = refusingDocker();
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource,
    workflowRunner: runtime.workflowRunner, kubernetesRouter: runtime.kubernetesRouter });
  const kube = createKubernetesRouterServer(runtime.kubernetesRouter);
  for (const server of [arm, kube]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const server of [arm, kube]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await runtime.dispose?.();
  });
  const armPort = arm.address().port;

  assert.equal((await send(armPort, 'PUT', `${subscriptionPath}/resourceGroups/rg-aks-gate?api-version=2021-04-01`, { body: { location: 'eastus' } })).status, 201);
  const created = await send(armPort, 'PUT', `${clusterPath}?api-version=2024-02-01`, { body: {
    location: 'eastus',
    identity: { type: 'SystemAssigned' },
    properties: {
      dnsPrefix: 'aks-gate',
      kubernetesVersion: '1.29.2',
      agentPoolProfiles: [{ name: 'systempool', count: 1, vmSize: 'Standard_DS2_v2', mode: 'System', osType: 'Linux' }],
    },
  } });
  assert.ok([200, 201, 202].includes(created.status), JSON.stringify(created.body));

  const credentials = await send(armPort, 'POST', `${clusterPath}/listClusterAdminCredential?api-version=2024-02-01`, { body: {} });
  assert.equal(credentials.status, 200);
  const kubeconfig = Buffer.from(credentials.body.kubeconfigs[0].value, 'base64').toString();
  const token = /token: (\S+)/.exec(kubeconfig)[1];
  const fqdn = /server: https:\/\/(\S+)/.exec(kubeconfig)[1];

  const runCommand = await send(armPort, 'POST', `${clusterPath}/runCommand?api-version=2024-02-01`, { body: { command: 'kubectl get nodes' } });
  assert.equal(runCommand.status, 409);
  assert.equal(runCommand.body.error.code, 'DockerWorkloadsDisabled');
  assert.match(runCommand.body.error.message, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);

  const version = await send(kube.address().port, 'GET', '/version', { headers: { host: fqdn, authorization: `Bearer ${token}` } });
  assert.equal(version.status, 503);
  assert.match(version.body.message, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);

  assert.equal((await send(armPort, 'DELETE', `${clusterPath}?api-version=2024-02-01`)).status < 300, true);
});

test('AKS manager refuses to reach Docker when disabled', async () => {
  const manager = createAksClusterManager({ dockerWorkloads: false });
  manager.docker = refusingDocker();
  await assert.rejects(manager.initialize(), DockerWorkloadsDisabledError);
});

test('Docker-backed provisioners refuse to run without the opt-in', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-docker-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const resource = { id: `${subscriptionPath}/resourceGroups/rg/providers/Microsoft.Web/sites/app`, name: 'app', properties: {} };

  const functions = createDockerFunctionsProvisioner({ images: new Map([['app:1', `sha256:${'a'.repeat(64)}`]]),
    directory, preparePlatform: async () => ({}), dockerWorkloads: false });
  await assert.rejects(functions({ resource, signal }), { code: 'DockerWorkloadsDisabled' });

  const containerApps = createDockerContainerAppProvisioner({ images: new Map(), directory, dockerWorkloads: false });
  await assert.rejects(containerApps({ resource, signal }), { code: 'DockerWorkloadsDisabled' });

  const platform = createNativeFunctionsPlatform({ identityService: {}, storageRouter: () => null, store: new ResourceStore(), dockerWorkloads: false });
  await assert.rejects(platform({ resource, signal, directory }), { code: 'DockerWorkloadsDisabled' });

  await assert.rejects(createIsolatedServiceBusBackend({ directory, queues: ['q'] }), { code: 'DockerWorkloadsDisabled' });
});
