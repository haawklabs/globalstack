import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';
import { DockerClient } from '../../azure-data-plane/src/docker-socket.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { replaceState } from '../../azure-control-plane/src/state-endpoint.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { serializeState } from '../../core/src/state-format.mjs';

const newId = () => randomBytes(32).toString('hex');

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'gs-docker-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

// A Docker Engine that answers each request with the given handler and records what it was asked.
async function engine(t, handle) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const seen = { method: request.method, url: request.url, type: request.headers['content-type'], body: String(Buffer.concat(chunks)) };
    requests.push(seen);
    await handle(seen, response);
  });
  const socketPath = join(await directory(t), 'engine.sock');
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { docker: new DockerClient({ socketPath }), socketPath, requests };
}

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

// The Engine answers an exec start on the bare connection and ends the output by closing it.
async function rawStream(response, chunks) {
  const { socket } = response;
  socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.raw-stream\r\n\r\n');
  for (const chunk of chunks) {
    await delay(5);
    socket.write(chunk);
  }
  socket.end();
}

const pieces = (data, size) => Array.from({ length: Math.ceil(data.length / size) }, (_, index) => data.subarray(index * size, (index + 1) * size));

function manager(docker) {
  const clusters = createAksClusterManager({ dockerWorkloads: true });
  clusters.docker = docker;
  return clusters;
}

test('each call sends the method, path, query and body that the Engine expects', async t => {
  const id = newId();
  const { docker, requests } = await engine(t, ({ url }, response) => reply(response, 200, url.startsWith('/containers/json') ? [] : { Id: id }));
  await docker.ping();
  await docker.getImage('registry.local:5000/rancher/k3s:v1@sha256:00').inspect();
  await docker.getImage('a b?c#d').inspect();
  await docker.listContainers({ all: true, filters: { label: ['io.globalstack.resource-id=/a b&c'] } });
  const container = await docker.createContainer({ name: 'gs one&two', Image: 'k3s', Env: ['K3S_TOKEN=t'] });
  assert.equal(container.id, id);
  await container.start();
  await container.inspect();
  await docker.getContainer('a/b?c').remove({ force: true, v: true });
  await (await container.exec({ Cmd: ['true'] })).inspect();
  await docker.createNetwork({ Name: 'net', Driver: 'bridge' });
  await docker.getNetwork('a#b').inspect();
  await docker.getNetwork('net').remove();

  const json = 'application/json';
  assert.deepEqual(requests.map(({ method, url, type, body }) => [method, url, type, body && JSON.parse(body)]), [
    ['GET', '/_ping', undefined, ''],
    ['GET', '/images/registry.local:5000/rancher/k3s:v1@sha256:00/json', undefined, ''],
    ['GET', '/images/a%20b%3Fc%23d/json', undefined, ''],
    ['GET', `/containers/json?all=true&filters=${encodeURIComponent('{"label":["io.globalstack.resource-id=/a b&c"]}')}`, undefined, ''],
    ['POST', '/containers/create?name=gs%20one%26two', json, { name: 'gs one&two', Image: 'k3s', Env: ['K3S_TOKEN=t'] }],
    ['POST', `/containers/${id}/start`, undefined, ''],
    ['GET', `/containers/${id}/json`, undefined, ''],
    ['DELETE', '/containers/a%2Fb%3Fc?force=true&v=true', undefined, ''],
    ['POST', `/containers/${id}/exec`, json, { AttachStdout: true, AttachStderr: true, Tty: true, Cmd: ['true'] }],
    ['GET', `/exec/${id}/json`, undefined, ''],
    ['POST', '/networks/create', json, { Name: 'net', Driver: 'bridge' }],
    ['GET', '/networks/a%23b', undefined, ''],
    ['DELETE', '/networks/net', undefined, ''],
  ]);
});

test('a refused call carries the status code and the message of the Engine', async t => {
  const { docker } = await engine(t, ({ url }, response) => {
    const [, status] = /status-(\d+)/.exec(url);
    if (status === '304') return reply(response, 304);
    if (status === '500') return response.writeHead(500).end('plain failure\n');
    return reply(response, Number(status), { message: `Docker says ${status}` });
  });
  for (const status of [404, 409]) {
    await assert.rejects(docker.getContainer(`status-${status}`).inspect(), { statusCode: status, message: `(HTTP code ${status}) Docker says ${status}` });
  }
  await assert.rejects(docker.getContainer('status-304').start(), { statusCode: 304 });
  await assert.rejects(docker.getContainer('status-500').start(), { statusCode: 500, message: '(HTTP code 500) plain failure' });
  await assert.rejects(docker.getExec('status-409').start(), { statusCode: 409 });
});

test('each call succeeds only on the statuses the Engine answers it with', async t => {
  let status;
  let plain = false;
  const id = newId();
  const { docker } = await engine(t, (_request, response) => (plain
    ? response.writeHead(status).end('OK\n')
    : reply(response, status, status === 204 ? undefined : { Id: id })));
  const container = docker.getContainer('one');
  const table = [
    ['ping', [200], () => docker.ping()],
    ['pull', [200], () => docker.pull('k3s')],
    ['image inspect', [200], () => docker.getImage('k3s').inspect()],
    ['container list', [200], () => docker.listContainers({ all: true, filters: {} })],
    ['container create', [200, 201], () => docker.createContainer({ name: 'one' })],
    ['container inspect', [200], () => container.inspect()],
    ['container start', [200, 204], () => container.start()],
    ['container remove', [200, 204], () => container.remove({ force: true, v: true })],
    ['exec create', [200, 201], () => container.exec({ Cmd: ['true'] })],
    ['exec start', [200, 204], () => docker.getExec('run').start()],
    ['exec inspect', [200], () => docker.getExec('run').inspect()],
    ['network create', [200, 201], () => docker.createNetwork({ Name: 'net' })],
    ['network inspect', [200], () => docker.getNetwork('net').inspect()],
    ['network remove', [200, 204], () => docker.getNetwork('net').remove()],
  ];
  for (const [name, succeeds, operation] of table) {
    for (status of [200, 201, 202, 204]) {
      if (succeeds.includes(status)) await assert.doesNotReject(operation(), `${name} ${status}`);
      else await assert.rejects(operation(), { statusCode: status }, `${name} ${status}`);
    }
  }
  status = 204;
  await assert.rejects(manager(docker).ensureImage('k3s'), { statusCode: 204 });
  // A proxy can answer a success with plain text. It fails only a call that reads the answer.
  plain = true;
  const reading = ['pull', 'container list', 'container create', 'container inspect', 'exec create', 'exec inspect', 'network inspect'];
  for (const [name, [success], operation] of table) {
    status = success;
    if (reading.includes(name)) await assert.rejects(operation(), name === 'pull' ? undefined : /not valid JSON/, name);
    else await assert.doesNotReject(operation(), name);
  }
});

test('the AKS runtime pulls a missing image, creates a missing network and ignores a missing container', async t => {
  const { docker, requests } = await engine(t, ({ method, url }, response) => {
    if (method === 'GET' || method === 'DELETE') return reply(response, 404, { message: 'No such object' });
    // The Engine answers a pull with 200 and a creation with 201.
    return reply(response, url.startsWith('/images/create') ? 200 : 201, url.startsWith('/images/create') ? undefined : { Id: newId() });
  });
  const clusters = manager(docker);
  await clusters.ensureImage('rancher/k3s:v1');
  await clusters.ensureNetwork({ id: '/clusters/one' });
  await clusters.removeContainer('gone');
  await clusters.removeNetwork('gone');
  assert.equal(requests.find(({ method }) => method === 'DELETE').url, '/containers/gone?force=true');
  assert.deepEqual(requests.filter(({ method }) => method === 'POST').map(({ url }) => url),
    ['/images/create?fromImage=rancher%2Fk3s&tag=v1', '/networks/create']);
});

test('the AKS runtime waits for a removal that is already in progress', async t => {
  const { docker, requests } = await engine(t, ({ method }, response) => (method === 'DELETE'
    ? reply(response, 409, { message: 'removal of container one is already in progress' })
    : reply(response, 404, { message: 'No such container: one' })));
  await manager(docker).removeContainer('one');
  assert.deepEqual(requests.map(({ method }) => method), ['DELETE', 'GET']);
});

const agentEntry = () => ({ id: '/clusters/one', name: 'one', image: 'k3s', serverContainerName: 'server', joinToken: 'join', commonLabels: {},
  networkName: 'net', agentContainerNames: [], agentContainerIds: [], nodeAssignments: {} });

test('a failed agent node removes only the container that the attempt created', async t => {
  let taken = true;
  const id = newId();
  const { docker, requests } = await engine(t, ({ url }, response) => {
    if (url.startsWith('/containers/json')) return reply(response, 200, []);
    if (url.startsWith('/containers/create')) return taken ? reply(response, 409, { message: 'name in use' }) : reply(response, 201, { Id: id });
    if (url.endsWith('/start')) return reply(response, 500, { message: 'no start' });
    return reply(response, 204);
  });
  const removed = () => requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url);
  await assert.rejects(manager(docker).createAgentNode(agentEntry(), { name: 'user' }, 0), { statusCode: 409 });
  assert.deepEqual(removed(), []);
  taken = false;
  await assert.rejects(manager(docker).createAgentNode(agentEntry(), { name: 'user' }, 0), { statusCode: 500 });
  assert.deepEqual(removed(), [`/containers/${id}?force=true`]);
});

test('containers are removed by ID, and by name only when the cluster owns them', async t => {
  let owner = '/clusters/other';
  const { docker, requests } = await engine(t, ({ method, url }, response) => {
    // The second one stands for an answer that ignored the label filter.
    if (url.startsWith('/containers/json')) return reply(response, 200, [{ Id: 'listed', Names: ['/reused'], Labels: { 'io.globalstack.resource-id': '/clusters/one' } }, { Id: 'stranger', Labels: {} }]);
    if (method === 'GET') return reply(response, 200, { Id: 'found', Config: { Labels: { 'io.globalstack.resource-id': owner } } });
    return reply(response, 204);
  });
  const removed = () => requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url);
  const clusters = manager(docker);
  clusters.execCommand = async () => ({ exitCode: 0, output: '' });
  clusters.waitForNodeAbsent = async () => {};
  const remove = () => clusters.removeAgentNode(agentEntry(), { nodeName: 'node', containerName: 'reused' });
  await remove();
  assert.deepEqual(removed(), []);
  owner = '/clusters/one';
  await remove();
  await clusters.removeContainersForResource('/clusters/one');
  await clusters.removeContainersForResource(undefined);
  assert.deepEqual(removed(), ['/containers/found?force=true', '/containers/listed?force=true']);
});

test('a creation answered without a valid ID gives no handle', async t => {
  let answer;
  const { docker, requests } = await engine(t, ({ url }, response) => {
    if (url.startsWith('/containers/json')) return reply(response, 200, []);
    if (url.endsWith('/start')) return reply(response, 304);
    return reply(response, 201, answer);
  });
  for (answer of [{}, { Id: '' }, { Id: 'undefined' }, { Id: 'abc' }, { Id: `${newId()}/..` }, undefined]) {
    await assert.rejects(docker.createContainer({ name: 'one' }), /valid ID/);
    await assert.rejects(docker.getContainer('one').exec({ Cmd: ['true'] }), /valid ID/);
    await assert.rejects(manager(docker).createAgentNode(agentEntry(), { name: 'user' }, 0), /valid ID/);
  }
  assert.deepEqual(requests.filter(({ method, url }) => method === 'DELETE' || url.endsWith('/start')), []);
});

test('an empty or dot name is refused before a request is sent', async t => {
  const { docker, requests } = await engine(t, (_request, response) => reply(response, 200, {}));
  for (const name of [undefined, '', '.', '..']) {
    for (const call of [() => docker.getContainer(name), () => docker.getExec(name), () => docker.getNetwork(name),
      () => docker.getImage(name).inspect(), () => docker.pull(name), () => docker.createContainer({ name })]) {
      await assert.rejects(async () => call(), /name or ID/, String(name));
    }
  }
  assert.deepEqual(requests, []);
});

test('an agent whose creation answer is lost is found by its attempt and removed', async t => {
  const [ours, stranger] = [newId(), newId()];
  const attempts = [];
  const { docker, requests } = await engine(t, ({ url, body }, response) => {
    if (url.startsWith('/containers/create')) {
      attempts.push(JSON.parse(body).Labels['io.globalstack.aks.attempt']);
      return response.socket.destroy();
    }
    if (url.startsWith('/containers/json')) {
      return reply(response, 200, [{ Id: stranger, Labels: {} }, { Id: ours, Labels: { 'io.globalstack.aks.attempt': attempts.at(-1) } }]);
    }
    return reply(response, 204);
  });
  for (let run = 0; run < 2; run += 1) await assert.rejects(manager(docker).createAgentNode(agentEntry(), { name: 'user' }, 0), { code: 'ECONNRESET' });
  assert.notEqual(attempts[0], attempts[1]);
  const listed = requests.filter(({ url }) => url.startsWith('/containers/json'));
  assert.ok(listed.every(({ url }, run) => decodeURIComponent(url).includes(`io.globalstack.aks.attempt=${attempts[run]}`)));
  assert.deepEqual(requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url), Array(2).fill(`/containers/${ours}?force=true`));
});

test('a network is removed only when its labels say it is the cluster network of that name', async t => {
  const resource = { id: '/clusters/one' };
  let labels;
  const { docker, requests } = await engine(t, ({ method }, response) => (method === 'GET'
    ? reply(response, 200, { Id: 'network-id', Labels: labels })
    : reply(response, 204)));
  const clusters = manager(docker);
  const { networkName } = await clusters.ensureNetwork(resource);
  for (labels of [undefined, {}, { 'io.globalstack.resource-id': '/clusters/other' }]) await clusters.removeNetwork(networkName);
  labels = { 'io.globalstack.resource-id': resource.id };
  await clusters.removeNetwork(networkName);
  assert.deepEqual(requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url), ['/networks/network-id']);
});

test('an unreadable answer is not quoted in the error', async t => {
  const secret = newId();
  const { docker } = await engine(t, (_request, response) => response.end(`{"Env":["K3S_TOKEN=${secret}" oops`));
  await assert.rejects(docker.getContainer('one').inspect(), error => !error.message.includes(secret.slice(0, 8)) && !error.message.includes('K3S') && /not valid JSON/.test(error.message));
});

test('only the status says that something is missing, not a number inside an ID', async t => {
  const id = `404${newId().slice(3)}`;
  let status = 500;
  const { docker, requests } = await engine(t, (_request, response) => reply(response, status, { message: `cannot handle ${id}: 404 already in progress` }));
  const clusters = manager(docker);
  await assert.rejects(clusters.removeContainer(id), { statusCode: 500 });
  await assert.rejects(clusters.ensureImage('k3s'), { statusCode: 500 });
  await assert.rejects(clusters.removeNetwork('net'), { statusCode: 500 });
  assert.equal(requests.length, 3);
  const untyped = message => manager({ getContainer: () => ({ remove: async () => { throw new Error(message); } }) }).removeContainer('one');
  await untyped('HTTP 404');
  await assert.rejects(untyped(`transport failed for ${id}`), /transport failed/);
});

const clusterResource = extra => ({ id: '/subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerService/managedClusters/one', name: 'one', location: 'eastus',
  properties: { fqdn: 'one.local', ...extra } });
const deferred = () => clusterResource({ aadProfile: { managed: true }, disableLocalAccounts: true });
const queries = requests => requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url.split('?')[1]);

// A Docker Engine that holds one container of the cluster and refuses to create another.
const refusingEngine = t => engine(t, ({ method, url }, response) => {
  if (url === '/_ping' || url.startsWith('/images/')) return reply(response, 200, {});
  if (url.startsWith('/containers/json')) {
    const [label] = JSON.parse(new URL(url, 'http://engine').searchParams.get('filters')).label;
    const [name, ...value] = label.split('=');
    return reply(response, 200, [{ Id: 'old', Labels: { [name]: value.join('=') } }]);
  }
  if (url.startsWith('/containers/create')) return reply(response, 500, { message: 'no room' });
  if (method === 'DELETE') return reply(response, 204);
  if (url === '/networks/create') return reply(response, 201, { Id: 'net' });
  return reply(response, 404, { message: 'missing' });
});

test('volumes go with a failed first provisioning and stay when a replacement fails', async t => {
  t.mock.method(console, 'error', () => {});
  const { docker, requests } = await refusingEngine(t);
  const clusters = manager(docker);
  const cleanup = t.mock.method(clusters, 'cleanupEntry');
  const provision = async resource => {
    requests.length = 0;
    const before = cleanup.mock.callCount();
    clusters.registerCluster(resource);
    await clusters.clustersById.get(resource.id.toLowerCase()).readyPromise;
    await Promise.all(cleanup.mock.calls.slice(before).map(call => call.result));
    return queries(requests);
  };
  // The leftover of an earlier run keeps its volumes. What this attempt made does not.
  assert.deepEqual(await provision(clusterResource()), ['force=true', 'force=true&v=true']);
  assert.deepEqual(await provision(clusterResource({ kubernetesVersion: '1.30.10' })), ['force=true', 'force=true', 'force=true']);
});

test('volumes go with a deleted cluster and stay through a replacement, a state change and a shutdown', async t => {
  const { docker, requests } = await refusingEngine(t);
  const clusters = manager(docker);
  const cleanup = t.mock.method(clusters, 'cleanupEntry');
  const after = async act => {
    requests.length = 0;
    const before = cleanup.mock.callCount();
    await act();
    await Promise.all(cleanup.mock.calls.slice(before).map(call => call.result));
    return queries(requests);
  };
  clusters.registerCluster(deferred());
  const replaced = clusterResource({ aadProfile: { managed: true }, disableLocalAccounts: true, kubernetesVersion: '1.30.10' });
  assert.deepEqual(await after(async () => {
    clusters.registerCluster(replaced);
    await clusters.clustersById.get(replaced.id.toLowerCase()).readyPromise;
  }), ['force=true']);
  assert.deepEqual(await after(() => clusters.unregisterCluster(replaced)), ['force=true&v=true']);
  clusters.registerCluster(deferred());
  assert.deepEqual(await after(() => clusters.unregisterCluster(deferred(), { replaced: true })), ['force=true']);
  clusters.registerCluster(deferred());
  assert.deepEqual(await after(() => clusters.dispose()), ['force=true']);
});

test('a reset or import of the state is not a delete of the cluster', async t => {
  const { docker, requests } = await refusingEngine(t);
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  t.after(() => runtime.dispose());
  const clusters = runtime.kubernetesRouter.clusterManager;
  clusters.docker = docker;
  clusters.dockerWorkloads = true;
  const cleanup = t.mock.method(clusters, 'cleanupEntry');
  const route = { subscriptionId: store.subscriptionId, resourceGroupName: 'g', providerNamespace: 'Microsoft.ContainerService', typePath: 'managedClusters/one' };
  store.putResourceGroup(route.subscriptionId, 'g', { location: 'eastus' });
  store.putResource({ ...route, body: deferred(), capability: capabilityForResourceType('Microsoft.ContainerService/managedClusters') });
  const resource = store.getResource(route);
  clusters.registerCluster(resource);
  await replaceState({ store, document: serializeState(new ResourceStore({ subscriptionId: store.subscriptionId })), onResourceDelete: runtime.unsyncResource });
  await Promise.all(cleanup.mock.calls.map(call => call.result));
  assert.deepEqual(queries(requests), ['force=true']);
});

test('a pull does not scan an unfinished progress line again with every piece', async t => {
  const { docker } = await engine(t, async (_request, response) => {
    response.write('{"status":"');
    for (let piece = 0; piece < 100; piece += 1) {
      response.write('~'.repeat(1024));
      await delay(2);
    }
    response.end('"}\n');
  });
  const { split } = String.prototype;
  let longest = 0;
  t.mock.method(String.prototype, 'split', function (...args) {
    if (this.includes('~~~')) longest = Math.max(longest, this.length);
    return split.apply(this, args);
  });
  await docker.pull('k3s');
  assert.ok(longest > 0 && longest < 50 * 1024, `scanned ${longest} characters at once`);
});

test('a pull names the repository and tag apart', async t => {
  const { docker, requests } = await engine(t, (_request, response) => response.end());
  for (const image of ['k3s', 'registry.local:5000/k3s', 'registry.local:5000/k3s:v1', 'k3s@sha256:00']) await docker.pull(image);
  assert.deepEqual(requests.map(({ url }) => Object.fromEntries(new URL(url, 'http://engine').searchParams)), [
    { fromImage: 'k3s', tag: 'latest' },
    { fromImage: 'registry.local:5000/k3s', tag: 'latest' },
    { fromImage: 'registry.local:5000/k3s', tag: 'v1' },
    { fromImage: 'k3s', tag: 'sha256:00' },
  ]);
});

test('a pull ends when its progress ends and fails on an error inside it', async t => {
  let lines;
  let finished = false;
  const { docker } = await engine(t, async (_request, response) => {
    for (const chunk of pieces(Buffer.from(lines), 3)) {
      response.write(chunk);
      await delay(1);
    }
    finished = true;
    response.end();
  });
  lines = '{"status":"Téléchargement"}\r\n{"status":"done"}\r\n';
  await docker.pull('k3s');
  assert.equal(finished, true);
  const failure = { error: 'toomanyrequests', errorDetail: { message: 'too many requests: é' } };
  for (const end of ['\r\n{"status":"after"}\r\n', '']) {
    lines = `{"status":"Pulling"}\r\n${JSON.stringify(failure)}${end}`;
    await assert.rejects(docker.pull('k3s'), { message: 'too many requests: é' });
  }
  lines = '{"error":"no space left"}\n';
  await assert.rejects(docker.pull('k3s'), { message: 'no space left' });
});

function execEngine(t, chunks, result = { ExitCode: 0 }) {
  const run = 'e'.repeat(64);
  return engine(t, async ({ url }, response) => {
    if (url === '/containers/one/exec') return reply(response, 201, { Id: run });
    if (url === `/exec/${run}/json`) return reply(response, 200, result);
    return rawStream(response, chunks);
  });
}

test('exec creates and starts with a terminal and keeps the output as it is', async t => {
  // The last one starts like the header of a multiplexed stream.
  for (const text of ['', 'ok', 'apiVersion: v1\r\nclusters: é €\r\n', '\u0001\0\0\0\0\0\0\u0002ABCD', '\u0001\0\0']) {
    const { docker, requests } = await execEngine(t, pieces(Buffer.from(text), 3), { ExitCode: 3 });
    assert.deepEqual(await manager(docker).execCommand(docker.getContainer('one'), ['run']), { output: text, exitCode: 3 });
    assert.deepEqual([JSON.parse(requests[0].body).Tty, JSON.parse(requests[1].body)], [true, { Detach: false, Tty: true }]);
  }
});

test('exec output that ends while the command still runs is a failure', async t => {
  const { docker } = await execEngine(t, [Buffer.from('part')], { Running: true, ExitCode: null });
  assert.equal((await manager(docker).execCommand(docker.getContainer('one'), ['run'])).exitCode, 1);
});

test('a remote DOCKER_HOST is refused unless a local socket is named', async t => {
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  delete process.env.GLOBALSTACK_DOCKER_SOCKET;
  const clusters = () => createAksClusterManager({ dockerWorkloads: true });
  for (const host of ['tcp://10.0.0.1:2375', 'ssh://user@remote', 'http://remote:2375', 'https://remote:2376', 'remote:2375']) {
    process.env.DOCKER_HOST = host;
    assert.throws(() => clusters().getDockerClient(), /Set GLOBALSTACK_DOCKER_SOCKET/, host);
    await assert.rejects(clusters().initialize(), /DOCKER_HOST names a remote Docker/);
    await clusters().cleanupEntry({ id: 'one', networkName: 'net', ownedNetwork: true });
  }
  for (const host of ['', 'unix:///run/user/1000/docker.sock', 'npipe:////./pipe/docker_engine']) {
    process.env.DOCKER_HOST = host;
    assert.equal(clusters().getDockerClient().socketPath, '/var/run/docker.sock', host);
  }
  process.env.DOCKER_HOST = 'tcp://10.0.0.1:2375';
  // Set after the runtime was loaded.
  process.env.GLOBALSTACK_DOCKER_SOCKET = '/run/custom.sock';
  assert.equal(clusters().getDockerClient().socketPath, '/run/custom.sock');
});

test('a connection that closes halfway fails the call', { timeout: 10_000 }, async t => {
  const { docker } = await engine(t, async ({ url }, response) => {
    if (url === '/_ping') return response.socket.destroy();
    response.writeHead(url.includes('refused') ? 500 : 200);
    response.write('{"status":"Pulling"}\n');
    await delay(5);
    return response.socket.destroy();
  });
  await assert.rejects(docker.ping(), { code: 'ECONNRESET' });
  await assert.rejects(docker.pull('k3s'), { code: 'ECONNRESET' });
  await assert.rejects(docker.getContainer('one').inspect(), { code: 'ECONNRESET' });
  await assert.rejects(docker.getContainer('refused').inspect(), { code: 'ECONNRESET' });
  await assert.rejects(docker.getExec('run').start(), { code: 'ECONNRESET' });
});

test('a missing or refusing socket fails with its system error', async t => {
  const path = await directory(t);
  await assert.rejects(new DockerClient({ socketPath: join(path, 'missing.sock') }).ping(), { code: 'ENOENT' });
  await writeFile(join(path, 'dead.sock'), '');
  await assert.rejects(new DockerClient({ socketPath: join(path, 'dead.sock') }).ping(), { code: 'ECONNREFUSED' });
});

test('a command that stays quiet is not cut off by a client timeout', { timeout: 20_000 }, async t => {
  // Longer than the 5 s socket timeout of the default Node agent.
  const { docker } = await engine(t, async (_request, response) => {
    await delay(5_500);
    await rawStream(response, ['late']);
  });
  assert.equal(String(await docker.getExec('run').start()), 'late');
});
