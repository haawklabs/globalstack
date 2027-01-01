import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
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
// A Docker Engine that remembers its containers with their labels and volumes, and the cluster network.
// hold() stops the next request of one kind until release(), which can make it fail.
async function clusterEngine(t) {
  const containers = new Map();
  const networks = new Map();
  const held = {};
  const engineState = { refuse: () => false, lose: () => false };
  const add = (name, labels) => {
    const id = newId();
    containers.set(id, { name, labels });
    engineState.volumes.add(id);
    return id;
  };
  engineState.volumes = new Set();
  engineState.commands = [];
  const stopAt = async kind => {
    const hold = held[kind];
    if (!hold) return false;
    delete held[kind];
    hold.arrived();
    return hold.failed;
  };
  const { socketPath } = await engine(t, async ({ method, url, body }, response) => {
    const { pathname, searchParams } = new URL(url, 'http://engine');
    const [, kind, reference] = pathname.split('/');
    if (kind === '_ping' || pathname === '/images/create') {
      const failed = await stopAt(kind === '_ping' ? 'ping' : 'pull');
      return reply(response, failed ? 500 : 200, {});
    }
    if (kind === 'images') return reply(response, held.pull ? 404 : 200, {});
    if (kind === 'exec') {
      if (!pathname.endsWith('/start')) return reply(response, 200, { ExitCode: 0 });
      await stopAt('exec');
      return reply(response, 200, {});
    }
    if (pathname.endsWith('/exec')) {
      engineState.commands.push(JSON.parse(body).Cmd.join(' '));
      return reply(response, 201, { Id: newId() });
    }
    if (kind === 'networks') {
      if (method === 'POST') {
        const { Name, Labels } = JSON.parse(body);
        networks.set(Name, { Id: `id-of-${Name}`, Labels });
        return reply(response, 201, {});
      }
      const [name, network] = [...networks].find(([key, value]) => key === reference || value.Id === reference) ?? [];
      if (method === 'GET') await stopAt('network');
      if (!network) return reply(response, 404, { message: 'no network' });
      if (method === 'DELETE') networks.delete(name);
      return reply(response, method === 'DELETE' ? 204 : 200, method === 'DELETE' ? undefined : network);
    }
    if (reference === 'json') {
      const [label] = JSON.parse(searchParams.get('filters')).label;
      const [name, value] = [label.slice(0, label.indexOf('=')), label.slice(label.indexOf('=') + 1)];
      return reply(response, 200, [...containers].filter(([, item]) => item.labels[name] === value).map(([Id, item]) => ({ Id, Labels: item.labels })));
    }
    if (reference === 'create') {
      const name = searchParams.get('name');
      const { Labels } = JSON.parse(body);
      await stopAt('create');
      if (engineState.refuse(Labels)) return reply(response, 500, { message: 'no room' });
      if ([...containers.values()].some(item => item.name === name)) return reply(response, 409, { message: 'name in use' });
      const Id = add(name, Labels);
      return engineState.lose(Labels) ? reply(response, 500, { message: 'the answer was lost' }) : reply(response, 201, { Id });
    }
    if (reference === hostname()) await stopAt('self');
    if (method === 'DELETE') {
      await stopAt('delete');
      containers.delete(reference);
      if (searchParams.get('v') === 'true') engineState.volumes.delete(reference);
      return reply(response, 204);
    }
    if (pathname.endsWith('/start')) return reply(response, 204);
    const [Id, found] = [...containers].find(([key, item]) => key === reference || item.name === reference) ?? [];
    return found ? reply(response, 200, { Id, Config: { Labels: found.labels }, State: { Running: true } }) : reply(response, 404, { message: 'missing' });
  });
  const hold = kind => {
    const reached = Promise.withResolvers();
    const result = Promise.withResolvers();
    held[kind] = { arrived: reached.resolve, failed: result.promise };
    return { reached: reached.promise, release: ({ fail = false } = {}) => result.resolve(fail) };
  };

  // The manager makes its own client, as in production, so that its calls end with the work that makes them.
  const clusters = createAksClusterManager({ dockerWorkloads: true, dockerSocketPath: socketPath });
  t.mock.method(console, 'error', () => {});
  t.mock.method(clusters, 'waitForBackend', async () => ({ endpointHost: 'server', endpointPort: 6443 }));
  for (const step of ['waitForNodeCount', 'bootstrapRbacBindings', 'syncServiceExposureEndpoints', 'syncIngressEndpoints', 'startAutoscaler']) {
    t.mock.method(clusters, step, async () => {});
  }
  const writes = [];
  clusters.store = { updateAksRuntimePoolState: (...write) => writes.push(write) };
  const register = resource => {
    clusters.registerCluster(resource);
    return clusters.clustersById.get(resource.id.toLowerCase());
  };
  const settle = async () => {
    while (clusters.turns.size) await Promise.all(clusters.turns.values());
  };
  return { clusters, containers, networks, add, hold, register, settle, writes, state: engineState };
}

const pools = { agentPoolProfiles: [{ name: 'system', count: 2 }] };
const newer = { ...pools, kubernetesVersion: '1.30.10' };
const ids = docker => [...docker.containers.keys()].sort();
const volumes = docker => [...docker.state.volumes].sort();

// The work that replaces a hanging call ends it. Nothing is released, and the test limit would fail a wait.
test('an import, a delete or an update ends a hanging Docker call and starts at once', async t => {
  for (const [point, act] of [
    ['pull', 'import'], ['pull', 'delete'], ['pull', 'update'], ['ping', 'import'], ['exec', 'delete'],
  ]) {
    const docker = await clusterEngine(t);
    if (point === 'exec') docker.clusters.waitForBackend.mock.restore();
    const stop = docker.hold(point);
    const older = docker.register(clusterResource(pools));
    await stop.reached;
    const started = performance.now();
    if (act !== 'update') docker.clusters.unregisterCluster(clusterResource(pools), { replaced: act === 'import' });
    const current = docker.register(clusterResource(newer));
    // The held command is the older server's. The newer one is not asked for readiness by a command.
    if (point === 'exec') t.mock.method(docker.clusters, 'waitForBackend', async () => ({ endpointHost: 'server', endpointPort: 6443 }));
    await docker.settle();
    assert.ok(performance.now() - started < 5_000, point);
    assert.deepEqual([older.error, current.error, current.ready, ids(docker).length, docker.networks.size], [null, null, true, 2, 1], `${point} ${act}`);
    stop.release();
    t.mock.restoreAll();
  }
});

test('an attempt that waits for its server creates no agent after it was replaced', async t => {
  const docker = await clusterEngine(t);
  const reached = Promise.withResolvers();
  const ready = Promise.withResolvers();
  t.mock.method(docker.clusters, 'waitForBackend', async () => {
    reached.resolve();
    await ready.promise;
    return { endpointHost: 'server', endpointPort: 6443 };
  });
  docker.register(clusterResource(pools));
  await reached.promise;
  const creations = [];
  docker.state.refuse = labels => { creations.push(labels); return false; };
  docker.clusters.unregisterCluster(clusterResource(pools));
  ready.resolve();
  await docker.settle();
  assert.deepEqual([creations, ids(docker), volumes(docker), docker.networks.size], [[], [], [], 0]);
});

test('delete during provisioning leaves nothing, also when a creation is not yet answered', async t => {
  for (const point of ['pull', 'create']) {
    const docker = await clusterEngine(t);
    const stop = docker.hold(point);
    const entry = docker.register(clusterResource(pools));
    await stop.reached;
    docker.clusters.unregisterCluster(clusterResource(pools));
    await delay(50);
    stop.release();
    await delay(50);
    await docker.settle();
    assert.deepEqual([entry.error, ids(docker), volumes(docker), docker.networks.size], [null, [], [], 0], point);
    t.mock.restoreAll();
  }
});

test('the cleanup of a deleted cluster does not take the network of the one created meanwhile', async t => {
  const docker = await clusterEngine(t);
  docker.register(clusterResource(pools));
  await docker.settle();
  const inspection = docker.hold('network');
  docker.clusters.unregisterCluster(clusterResource(pools));
  await inspection.reached;
  const current = docker.register(clusterResource(newer));
  await delay(200);
  inspection.release();
  await docker.settle();
  assert.deepEqual([current.ready, ids(docker).length, docker.networks.size], [true, 2, 1]);
});

test('a scale down that was overtaken does not count as done and leaves the new cluster alone', async t => {
  const docker = await clusterEngine(t);
  docker.register(clusterResource(pools));
  await docker.settle();
  const drain = docker.hold('exec');
  docker.register(clusterResource({ agentPoolProfiles: [{ name: 'system', count: 1 }] }));
  await drain.reached;
  docker.clusters.unregisterCluster(clusterResource(pools), { replaced: true });
  const before = docker.writes.length;
  const current = docker.register(clusterResource({ agentPoolProfiles: [{ name: 'system', count: 4 }] }));
  await delay(200);
  drain.release();
  await docker.settle();
  assert.deepEqual(docker.writes.slice(before), []);
  assert.deepEqual(docker.state.commands.filter(command => command.includes('delete node')), []);
  assert.deepEqual([current.ready, ids(docker).length], [true, 4]);
});

test('a delete ends a request to the cluster that gets no answer', async t => {
  const docker = await clusterEngine(t);
  const reached = Promise.withResolvers();
  const silent = createServer(() => reached.resolve()).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => { silent.closeAllConnections(); silent.close(); });
  docker.clusters.waitForNodeCount.mock.restore();
  t.mock.method(docker.clusters, 'waitForBackend', async () => ({ endpointHost: '127.0.0.1', endpointPort: silent.address().port, endpointTls: false }));
  docker.register(clusterResource(pools));
  await reached.promise;
  docker.clusters.unregisterCluster(clusterResource(pools));
  await docker.settle();
  assert.deepEqual([ids(docker), docker.networks.size], [[], 0]);
});

test('a delete during the first look at Docker does not settle how Docker is reached', async t => {
  const docker = await clusterEngine(t);
  const look = docker.hold('self');
  docker.register(clusterResource(pools));
  await look.reached;
  docker.clusters.unregisterCluster(clusterResource(pools));
  await docker.settle();
  assert.deepEqual([docker.clusters.ready, docker.clusters.mode], [false, null]);
  look.release();
});

test('an update of a cluster that is about to be ready keeps it until its workloads are read', async t => {
  const docker = await clusterEngine(t);
  const reached = Promise.withResolvers();
  const sync = Promise.withResolvers();
  t.mock.method(docker.clusters, 'syncServiceExposureEndpoints', async () => {
    reached.resolve();
    await sync.promise;
  });
  const older = docker.register(clusterResource(pools));
  await reached.promise;
  const read = t.mock.method(docker.clusters, 'captureWorkloadState', async () => ids(docker).length);
  t.mock.method(docker.clusters, 'restoreWorkloadState', async () => {});
  docker.register(clusterResource(newer));
  sync.reject(new Error('the request was aborted'));
  await docker.settle();
  assert.equal(older.error, null);
  assert.equal(await read.mock.calls[0].result, 2);
});

test('work on one cluster waits its turn', async t => {
  const docker = await clusterEngine(t);
  const entry = docker.register(clusterResource(pools));
  await docker.settle();
  t.mock.method(docker.clusters, 'waitForNodeAbsent', async () => {});
  const label = docker.hold('exec');
  const upgrade = docker.clusters.upgradeNodeImageVersion(clusterResource(), 'system');
  await label.reached;
  docker.register(clusterResource({ agentPoolProfiles: [{ name: 'system', count: 1 }] }));
  await delay(100);
  assert.deepEqual(docker.state.commands.filter(command => command.includes('drain')), []);
  label.release();
  assert.equal((await upgrade).count, 2);
  await docker.settle();
  assert.deepEqual([entry.error, ids(docker).length], [null, 1]);
});

test('an autoscaler tick is left out while other work runs on the cluster', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clusters = createAksClusterManager({ dockerWorkloads: true });
  const run = t.mock.method(clusters, 'reconcileAutoscaler', async () => {});
  t.mock.method(clusters, 'syncServiceExposureEndpoints', async () => {});
  clusters.startAutoscaler({ id: '/one', agentPools: [{ name: 'user', enableAutoScaling: true }] });
  const busy = Promise.withResolvers();
  const work = clusters.inTurn('/one', undefined, () => busy.promise);
  t.mock.timers.tick(5000);
  busy.resolve();
  await work;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.mock.callCount(), 0);
  t.mock.timers.tick(5000);
  await Promise.all(clusters.turns.values());
  assert.equal(run.mock.callCount(), 1);
});

test('a cluster does not wait for another one', async t => {
  const docker = await clusterEngine(t);
  const pull = docker.hold('pull');
  const slow = docker.register(clusterResource(pools));
  await pull.reached;
  const other = docker.register({ ...clusterResource(pools), id: `${clusterResource().id}2`, name: 'two', properties: { ...clusterResource(pools).properties, fqdn: 'two.example' } });
  await other.readyPromise;
  assert.deepEqual([other.ready, slow.ready], [true, false]);
  pull.release();
  await docker.settle();
});

test('a failed provisioning removes what it made with its volumes and keeps older volumes', async t => {
  const refuseAgents = labels => labels['io.globalstack.aks.role'] === 'agent';
  const first = await clusterEngine(t);
  const leftover = first.add('leftover', { 'io.globalstack.resource-id': clusterResource().id });
  first.state.refuse = refuseAgents;
  first.register(clusterResource(pools));
  await first.settle();
  assert.deepEqual([ids(first), volumes(first), first.networks.size], [[], [leftover], 0]);
  t.mock.restoreAll();

  // The server was created but its ID never arrived.
  const lost = await clusterEngine(t);
  lost.state.lose = labels => labels['io.globalstack.aks.role'] === 'server';
  lost.register(clusterResource(pools));
  await lost.settle();
  assert.deepEqual([ids(lost), volumes(lost)], [[], []]);
  t.mock.restoreAll();

  const docker = await clusterEngine(t);
  docker.register(clusterResource(pools));
  await docker.settle();
  const kept = volumes(docker);
  docker.state.refuse = refuseAgents;
  docker.register(clusterResource(newer));
  await docker.settle();
  assert.deepEqual([ids(docker), volumes(docker)], [[], kept]);
});

test('volumes go with a deleted cluster and stay through a replacement, a state change and a shutdown', async t => {
  for (const [act, kept] of [
    [clusters => clusters.unregisterCluster(clusterResource(pools)), 0],
    [clusters => clusters.unregisterCluster(clusterResource(pools), { replaced: true }), 2],
    [clusters => clusters.dispose(), 2],
    [clusters => clusters.registerCluster(clusterResource({ ...newer, aadProfile: { managed: true }, disableLocalAccounts: true })), 2],
  ]) {
    const docker = await clusterEngine(t);
    docker.register(clusterResource(pools));
    await docker.settle();
    await act(docker.clusters);
    await docker.settle();
    assert.deepEqual([ids(docker).length, volumes(docker).length], [0, kept]);
    t.mock.restoreAll();
  }
});

test('a reset or import of the state is not a delete of the cluster', async t => {
  const docker = await clusterEngine(t);
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  t.after(() => runtime.dispose());
  const clusters = runtime.kubernetesRouter.clusterManager;
  clusters.dockerSocketPath = docker.clusters.dockerSocketPath;
  clusters.dockerWorkloads = true;
  const route = { subscriptionId: store.subscriptionId, resourceGroupName: 'g', providerNamespace: 'Microsoft.ContainerService', typePath: 'managedClusters/one' };
  store.putResourceGroup(route.subscriptionId, 'g', { location: 'eastus' });
  store.putResource({ ...route, body: deferred(), capability: capabilityForResourceType('Microsoft.ContainerService/managedClusters') });
  const resource = store.getResource(route);
  clusters.registerCluster(resource);
  const id = docker.add('held', { 'io.globalstack.resource-id': resource.id });
  await replaceState({ store, document: serializeState(new ResourceStore({ subscriptionId: store.subscriptionId })), onResourceDelete: runtime.unsyncResource });
  await Promise.all(clusters.turns.values());
  assert.deepEqual([ids(docker), volumes(docker)], [[], [id]]);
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
