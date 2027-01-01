import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createAksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';

const exec = promisify(execFile);
const skip = process.env.GLOBALSTACK_TEST_DOCKER !== '1';
// The image the compute runtime tests already use, so no second image is pulled.
const image = 'ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391';

const lines = async args => (await exec('docker', args)).stdout.split('\n').filter(Boolean);
const containersOf = id => lines(['ps', '-a', '-q', '--filter', `label=io.globalstack.resource-id=${id}`]);
const networksOf = id => lines(['network', 'ls', '-q', '--filter', `label=io.globalstack.resource-id=${id}`]);
const volumesOf = async containers => (await lines(['inspect', '--format', '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}', ...containers]));

// A long output is compared around its first difference, which keeps a failure readable.
function assertSameText(actual, expected) {
  let at = 0;
  while (at < expected.length && actual[at] === expected[at]) at += 1;
  const around = text => JSON.stringify(text.slice(Math.max(0, at - 40), at + 40));
  assert.ok(actual === expected, `differs at ${at} (length ${actual.length}, expected ${expected.length}): ${around(actual)} instead of ${around(expected)}`);
}

test('the Docker calls of the AKS runtime work against a real Docker Engine', { skip, timeout: 300_000 }, async t => {
  const manager = createAksClusterManager({ dockerWorkloads: true });
  const docker = await manager.getDockerClient();
  await docker.ping();
  await manager.ensureImage(image);
  await assert.rejects(manager.ensureImage('ubuntu:gs-no-such-tag'), /not found|manifest unknown/i);

  const id = `/tests/aks-docker/${randomUUID()}`;
  const name = `gs-aks-test-${randomUUID().slice(0, 8)}`;
  const body = { name, Image: image, Cmd: ['sleep', '600'], Labels: { 'io.globalstack.resource-id': id } };
  t.after(() => manager.removeContainersForResource(id));
  const container = await docker.createContainer(body);
  await assert.rejects(docker.createContainer(body), { statusCode: 409 });
  await assert.rejects(container.exec({ AttachStdout: true, Cmd: ['true'] }), { statusCode: 409 });
  await container.start();
  await assert.rejects(container.start(), { statusCode: 304 });
  assert.equal((await container.inspect()).State.Running, true);
  await assert.rejects(docker.getContainer(`${name}-missing`).inspect(), { statusCode: 404, message: /No such container/ });

  const script = 'for i in $(seq 1 4000); do echo "línea $i € ünï"; done; echo to-stderr 1>&2';
  const expected = [...Array.from({ length: 4000 }, (_, index) => `línea ${index + 1} € ünï`), 'to-stderr', ''];
  // The runtime runs every command on a terminal: stderr is part of the output and lines end in CR LF.
  await t.test('a long output arrives whole', async () => {
    const { output, exitCode } = await manager.execCommand(container, ['sh', '-c', script]);
    assert.equal(exitCode, 0);
    assert.ok(Buffer.byteLength(output) > 65_536);
    assertSameText(output, expected.join('\r\n'));
  });
  await t.test('bytes that look like a stream header are ordinary output', async () => {
    assert.deepEqual(await manager.execCommand(container, ['printf', '\\1\\0\\0\\0\\0\\0\\0\\4ABCD']),
      { output: '\u0001\0\0\0\0\0\0\u0004ABCD', exitCode: 0 });
  });
  await t.test("the exit code is the command's", async () => {
    assert.deepEqual(await manager.execCommand(container, ['sh', '-c', 'echo failed; exit 3']), { output: 'failed\r\n', exitCode: 3 });
  });

  await t.test('a network is created once and removed', async () => {
    const { networkName } = await manager.ensureNetwork({ id });
    t.after(() => manager.removeNetwork(networkName));
    await manager.ensureNetwork({ id });
    assert.equal((await networksOf(id)).length, 1);
    await manager.removeNetwork(networkName);
    await assert.rejects(docker.getNetwork(networkName).inspect(), { statusCode: 404 });
    await manager.removeNetwork(networkName);
  });

  await manager.removeContainersForResource(id);
  assert.deepEqual([await containersOf(id), await networksOf(id)], [[], []]);
});

test('a managed cluster is created, runs a command and leaves nothing behind when deleted', { skip, timeout: 600_000 }, async t => {
  process.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS = '1';
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  const server = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource,
    workflowRunner: runtime.workflowRunner, kubernetesRouter: runtime.kubernetesRouter });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await runtime.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  async function call(method, path, body) {
    const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, location: response.headers.get('location'), body: text ? JSON.parse(text) : null };
  }
  async function until(predicate, label) {
    for (let attempt = 0; attempt < 180; attempt += 1) {
      const result = await predicate();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    assert.fail(`${label} did not happen`);
  }

  const group = `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/aks-docker-${randomUUID().slice(0, 8)}`;
  const id = `${group}/providers/Microsoft.ContainerService/managedClusters/aks-docker`;
  const version = 'api-version=2024-02-01';

  assert.equal((await call('PUT', `${group}?api-version=2021-04-01`, { location: 'eastus' })).status, 201);
  const created = await call('PUT', `${id}?${version}`, { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: {
    dnsPrefix: 'aks-docker', agentPoolProfiles: [{ name: 'systempool', count: 1, vmSize: 'Standard_DS2_v2', mode: 'System', osType: 'Linux' }] } });
  assert.ok([200, 201, 202].includes(created.status), `${created.status} ${JSON.stringify(created.body?.error)}`);

  // Credentials are answered once the cluster is ready, or with the reason it failed.
  const credentials = await call('POST', `${id}/listClusterAdminCredential?${version}`, {});
  assert.equal(credentials.status, 200, JSON.stringify(credentials.body?.error));
  // Only the address: a failed assertion prints what it was given, and the kubeconfig holds a token.
  const address = /server: (\S+)/.exec(Buffer.from(credentials.body.kubeconfigs[0].value, 'base64').toString())?.[1];
  assert.match(address ?? '', /^https:\/\/aks-docker/);
  const resourceId = (await call('GET', `${id}?${version}`)).body.id;
  const containers = await containersOf(resourceId);
  assert.equal(containers.length, 1);
  // The volumes of this cluster only: others on the same host come and go.
  const volumes = await volumesOf(containers);
  assert.ok(volumes.length > 0);

  async function run(command) {
    const accepted = await call('POST', `${id}/runCommand?${version}`, { command });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body?.error));
    const { pathname, search } = new URL(accepted.location);
    return until(async () => {
      const { properties } = (await call('GET', `${pathname}${search}`)).body;
      return properties.provisioningState !== 'running' && properties;
    }, `The result of ${command}`);
  }
  const nodes = await run('kubectl get nodes --no-headers');
  assert.equal(nodes.provisioningState, 'succeeded', nodes.logs);
  assert.equal(nodes.exitCode, 0);
  assert.match(nodes.logs, /^\S+\s+Ready\s.*$/);
  const failed = await run('echo nothing-there; exit 7');
  assert.deepEqual([failed.provisioningState, failed.exitCode, failed.logs], ['failed', 7, 'nothing-there']);

  assert.ok((await call('DELETE', `${id}?${version}`)).status < 300);
  await until(async () => !(await containersOf(resourceId)).length && !(await networksOf(resourceId)).length, 'The removal of the cluster');
  const remaining = new Set(await lines(['volume', 'ls', '-q']));
  assert.deepEqual(volumes.filter(volume => remaining.has(volume)), [], 'volumes left behind');
});
