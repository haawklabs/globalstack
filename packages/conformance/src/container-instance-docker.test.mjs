import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createContainerGroupRuntime } from '../../azure-data-plane/src/container-group-runtime.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const exec = promisify(execFile);
const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/aci-docker`;
const id = `${group}/providers/Microsoft.ContainerInstance/containerGroups/cg-docker`;
// The image the compute runtime tests already use, so no second image is pulled.
const image = 'ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391';

test('a container group deploys, runs, returns its logs and removes its container on delete', {
  skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 300000 }, async t => {
  const store = new ResourceStore();
  const runtime = createContainerGroupRuntime({ dockerWorkloads: true });
  const server = createArmServer({ store, containerGroupRuntime: runtime });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await runtime.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  async function call(method, path, body, query = '') {
    const response = await fetch(`${origin}${path}?api-version=2023-05-01${query}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const owned = async () => (await exec('docker', ['ps', '-a', '--filter', `label=globalstack.resource-id=${id.toLowerCase()}`,
    '--format', '{{.Names}} {{.Label "globalstack.managed"}} {{.Label "globalstack.owner"}}'])).stdout.trim().split('\n').filter(Boolean);
  async function until(predicate, label) {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const read = await call('GET', id);
      if (predicate(read.body.properties)) return read.body;
      assert.notEqual(read.body.properties.provisioningState, 'Failed', JSON.stringify(read.body.properties.instanceView));
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.fail(`The group did not reach ${label}`);
  }

  assert.equal((await call('PUT', group, { location: 'westus2' })).status, 201);
  const body = { location: 'westus2', properties: { osType: 'Linux', restartPolicy: 'Never', containers: [{ name: 'job', properties: { image,
    command: ['/bin/sh', '-c', 'echo "plain=$PLAIN secure=$TOKEN"; echo to-stderr 1>&2; echo ready; exec sleep 300'], ports: [{ port: 8080 }],
    environmentVariables: [{ name: 'PLAIN', value: 'visible' }, { name: 'TOKEN', secureValue: 'kept-out-of-reads' }],
    resources: { requests: { cpu: 0.5, memoryInGB: 0.25 } } } }],
    ipAddress: { type: 'Public', ports: [{ port: 8080, protocol: 'TCP' }] } } };
  const created = await call('PUT', id, body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.properties.provisioningState, 'Pending');

  const running = await until(properties => properties.instanceView.state === 'Running', 'Running');
  assert.equal(running.properties.provisioningState, 'Succeeded');
  const view = running.properties.containers[0].properties.instanceView;
  assert.equal(view.currentState.state, 'Running');
  assert.ok(Date.parse(view.currentState.startTime) > Date.now() - 300000);
  assert.ok(view.events.some(event => event.name === 'Started'));
  assert.match(running.properties.ipAddress.ip, /^\d+\.\d+\.\d+\.\d+$/);
  assert.deepEqual(running.properties.instanceView.globalstack.runtime, { mode: 'container', state: 'running' });
  assert.ok(!JSON.stringify(running).includes('kept-out-of-reads'));

  const containers = await owned();
  assert.equal(containers.length, 1);
  assert.match(containers[0], /^gs-container-group-[0-9a-f-]{36} container-group \S+$/);
  const name = containers[0].split(' ')[0];
  const inspected = JSON.parse((await exec('docker', ['inspect', name])).stdout)[0];
  assert.equal(inspected.HostConfig.Memory, 256 * 1024 * 1024);
  assert.equal(inspected.HostConfig.NanoCpus, 500000000);
  assert.deepEqual(inspected.HostConfig.PortBindings ?? {}, {});
  assert.ok(!inspected.Args.join(' ').includes('kept-out-of-reads') && !JSON.stringify(inspected.Config.Cmd).includes('kept-out-of-reads'));

  let logs;
  for (let attempt = 0; attempt < 40 && !logs?.body.content?.includes('ready'); attempt += 1) {
    logs = await call('GET', `${id}/containers/job/logs`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(logs.status, 200);
  assert.deepEqual(logs.body.content.split('\n').sort(), ['', 'plain=visible secure=kept-out-of-reads', 'ready', 'to-stderr']);
  assert.match((await call('GET', `${id}/containers/job/logs`, undefined, '&tail=2&timestamps=true')).body.content, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z \S+\n$/);
  assert.equal((await call('GET', `${id}/containers/other/logs`)).status, 404);

  assert.equal((await call('POST', `${id}/stop`)).status, 204);
  const stopped = (await call('GET', id)).body.properties;
  assert.equal(stopped.instanceView.state, 'Stopped');
  assert.equal(stopped.containers[0].properties.instanceView.currentState.detailStatus, 'Container stopped per client request');
  assert.equal(stopped.ipAddress.ip, undefined);
  assert.equal((await exec('docker', ['inspect', '--format', '{{.State.Running}}', name])).stdout.trim(), 'false');

  const removed = await call('DELETE', id);
  assert.equal(removed.status, 200);
  assert.deepEqual(await owned(), []);
  assert.equal((await exec('docker', ['network', 'ls', '--filter', `name=${name}-network`, '--format', '{{.Name}}'])).stdout.trim(), '');
  assert.equal((await call('GET', id)).status, 404);
});
