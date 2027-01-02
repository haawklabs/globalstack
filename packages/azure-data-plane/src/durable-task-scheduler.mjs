import { checkBridgePolicy } from './bridge-policy.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from './workload-owner.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http2 from 'node:http2';
import { requireFreeDisk } from './docker-workloads.mjs';
import { promisify } from 'node:util';
import { mayOperate } from './role-access.mjs';
import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';

const exec = promisify(execFile);
const lower = value => String(value ?? '').toLowerCase();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const durableTaskSchedulerImage = 'mcr.microsoft.com/dts/dts-emulator@sha256:82ceb7df2fdfc2e22b0013c7b87b7a8e443bcd220d4fb37c32ced8ee23438719';
export const durableTaskSchedulerAudiences = Object.freeze(['https://durabletask.io', 'https://durabletask.io/']);
export const durableTaskDataContributorRole = '0ad04412-c4d5-4796-b79c-f76d14c8d402';

export function parseDurableTaskSchedulerConnectionString(value) {
  assert.ok(typeof value === 'string' && value.length <= 2048, 'Durable Task Scheduler connection string is required');
  const entries = new Map();
  for (const part of value.split(';').map(item => item.trim()).filter(Boolean)) {
    const index = part.indexOf('=');
    assert.ok(index > 0, 'Malformed Durable Task Scheduler connection string');
    const key = part.slice(0, index).trim().toLowerCase();
    assert.ok(!entries.has(key), 'Duplicate Durable Task Scheduler connection string key');
    entries.set(key, part.slice(index + 1).trim());
  }
  const endpoint = new URL(entries.get('endpoint') ?? '');
  return { endpoint, authentication: entries.get('authentication') ?? '', clientId: entries.get('clientid'),
    taskHub: entries.get('taskhub'), entries };
}

// Only managed identity connections to a deployed scheduler in the workload
// subscription are routed; keys, credentials and foreign hosts are rejected.
export function resolveNativeDurableTaskSchedulerEndpoints({ settings, names, store, subscriptionId }) {
  assert.ok(Array.isArray(names) && names.length <= 4 && new Set(names).size === names.length);
  return names.flatMap(setting => {
    assert.match(setting, /^[A-Za-z][A-Za-z0-9_]{0,79}$/);
    if (settings[setting] === undefined) return [];
    const parsed = parseDurableTaskSchedulerConnectionString(settings[setting]);
    const { endpoint } = parsed;
    assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.port
      && !endpoint.search && !endpoint.hash && ['/', ''].includes(endpoint.pathname), `${setting} must name an HTTPS scheduler endpoint`);
    assert.match(endpoint.hostname, /^[a-z0-9][a-z0-9-]{1,62}\.[a-z0-9]+\.durabletask\.io$/, `${setting} must name a Durable Task Scheduler endpoint`);
    assert.equal(lower(parsed.authentication), 'managedidentity', `${setting} must use managed identity authentication`);
    assert.ok(parsed.clientId === undefined || uuid.test(parsed.clientId));
    assert.ok([...parsed.entries.keys()].every(key => ['endpoint', 'authentication', 'clientid', 'taskhub'].includes(key)),
      `${setting} contains unsupported connection string keys`);
    let scheduler;
    for (const resource of store.resources.values()) {
      if (lower(resource.type) !== 'microsoft.durabletask/schedulers'
        || new URL(resource.properties?.endpoint ?? 'https://invalid').hostname !== endpoint.hostname) continue;
      assert.ok(!scheduler, `${setting} endpoint matches more than one scheduler`);
      scheduler = resource;
    }
    assert.ok(scheduler && lower(/^\/subscriptions\/([^/]+)\//i.exec(scheduler.id)?.[1]) === lower(subscriptionId),
      `${setting} must refer to a deployed scheduler in the workload subscription`);
    return [{ setting, hostname: endpoint.hostname, schedulerId: scheduler.id, parsed }];
  });
}

export function rewriteDurableTaskSchedulerConnectionString(value, port) {
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  return value.split(';').map(part => {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim().toLowerCase() === 'endpoint') {
      const url = new URL(part.slice(index + 1).trim()); url.port = String(port);
      return `${part.slice(0, index)}=${url.origin}`;
    }
    return part;
  }).join(';');
}

export function deployedTaskHubs(store, schedulerId) {
  const prefix = `${lower(schedulerId)}/taskhubs/`;
  return [...store.resources.entries()].filter(([key, resource]) => key.startsWith(prefix)
    && lower(resource.type) === 'microsoft.durabletask/schedulers/taskhubs').map(([key]) => key.slice(prefix.length)).filter(name => !name.includes('/'));
}

// The client SDKs call the first service, the Functions host the second. Calls that are not listed, such as those for metrics, migrations
// and task hubs, are refused. Source: orchestrator_service.proto and backend_service.proto in microsoft/durabletask-protobuf.
const rpcMethods = {
  '/TaskHubSidecarService/': {
    'durable.hello': 'Hello',
    'durable.read': 'GetInstance WaitForInstanceStart WaitForInstanceCompletion GetOrchestrationHistory StreamInstanceHistory GetEntity',
    'durable.metadata.read': 'QueryInstances ListInstanceIds QueryEntities',
    'durable.write': 'StartInstance RaiseEvent TerminateInstance SuspendInstance ResumeInstance RewindInstance RestartInstance CloneInstance SignalEntity '
      + 'SkipGracefulOrchestrationTerminations',
    'durable.delete': 'PurgeInstances CleanEntityStorage',
    'durable.execute': 'GetWorkItems SendWorkerHeartbeat CompleteOrchestratorTask CompleteOrchestratorTaskWithExtendedSession CompleteActivityTask '
      + 'CompleteEntityTask CompleteEntityTaskWithExtendedSession AbandonTaskActivityWorkItem AbandonTaskOrchestratorWorkItem AbandonTaskEntityWorkItem '
      + 'ReleaseTaskOrchestratorWorkItem ReleaseTaskEntityWorkItem',
  },
  '/durabletask.protos.backend.v1.BackendService/': {
    'durable.hello': 'Ping',
    'durable.read': 'GetInstance WaitForInstance StreamInstanceHistory GetEntity',
    'durable.metadata.read': 'QueryInstances QueryEntities',
    'durable.write': 'CreateInstance AddEvent AddEvents RestartInstance SkipGracefulOrchestrationTerminations',
    'durable.delete': 'PurgeInstances CleanEntityStorage',
    'durable.execute': 'GetWorkItems SendWorkerHeartbeat BeginWorkerDrain GetOrchestrationRuntimeState CompleteActivityWorkItem AbandonActivityWorkItem '
      + 'CompleteOrchestrationWorkItem CompleteOrchestrationWorkItemWithExtendedSession AbandonOrchestrationWorkItem ReleaseOrchestrationWorkItem '
      + 'CompleteEntityWorkItem CompleteEntityWorkItemWithExtendedSession AbandonEntityWorkItem ReleaseEntityWorkItem',
  },
};
const rpcOperations = new Map(Object.entries(rpcMethods).flatMap(([service, operations]) => Object.entries(operations)
  .flatMap(([operation, names]) => names.split(' ').map(name => [service + name, operation]))));

export function createDurableTaskSchedulerAuthorizer({ store, trusts, acceptsPrincipal = () => true }) {
  const verify = createWorkloadClaimsVerifier({ trusts, audiences: [...durableTaskSchedulerAudiences] });
  return async ({ schedulerId, taskHub, authorization, method }) => {
    const match = /^\/subscriptions\/([a-f0-9-]{36})\/resourceGroups\/[^/]+\/providers\/Microsoft\.DurableTask\/schedulers\/[^/]+$/i.exec(schedulerId ?? '');
    if (!match) return { status: 'unavailable' };
    const scheduler = store.resources.get(lower(schedulerId));
    if (lower(scheduler?.type) !== 'microsoft.durabletask/schedulers') return { status: 'unavailable' };
    const claims = await verify({ authorization, subscription: match[1] });
    if (!claims || !acceptsPrincipal(claims)) return { status: 'unauthenticated' };
    if (!store.resources.has(lower(schedulerId))) return { status: 'unavailable' };
    if (typeof taskHub !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(taskHub)) return { status: 'not-found' };
    const hubId = lower(`${schedulerId}/taskHubs/${taskHub}`);
    if (lower(store.resources.get(hubId)?.type) !== 'microsoft.durabletask/schedulers/taskhubs') return { status: 'not-found' };
    const operation = rpcOperations.get(method);
    return operation && mayOperate({ store, principal: claims.principal, scope: hubId, operations: [operation] })
      ? { status: 'ok', principal: claims.principal } : { status: 'forbidden' };
  };
}

const grpcStatus = { unauthenticated: 16, forbidden: 7, 'not-found': 5, unavailable: 14 };

function trailersOnly(stream, code, message) {
  if (stream.destroyed || stream.headersSent) return;
  stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': String(code), 'grpc-message': encodeURIComponent(message) }, { endStream: true });
}

// A TLS gRPC front end with the scheduler hostname. Authorized streams are
// relayed to the operator-selected h2c backend; tokens never reach it.
export async function createDurableTaskSchedulerGateway({ store, trusts, schedulerId, tls, host = '127.0.0.1', port = 0, upstream, taskHub: selectedHub, acceptsPrincipal, acceptsSource = () => true, watch, signal, observe = () => {} }) {
  assert.ok(tls?.key && tls?.cert);
  const target = new URL(upstream);
  assert.equal(target.protocol, 'http:');
  const authorize = createDurableTaskSchedulerAuthorizer({ store, trusts, acceptsPrincipal });
  const active = new Set();
  let session;
  const upstreamSession = () => {
    if (!session || session.closed || session.destroyed) {
      session = http2.connect(target.origin);
      session.on('error', () => {});
    }
    return session;
  };
  const sessions = new Set();
  const server = http2.createSecureServer({ ...tls, allowHTTP1: false, ...(watch && { settings: { maxConcurrentStreams: 128 } }) });
  server.on('session', item => { sessions.add(item); item.once('close', () => sessions.delete(item)); });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    void (async () => {
      if (signal?.aborted) return trailersOnly(stream, 14, 'Scheduler backend unavailable.');
      if (!acceptsSource(stream.session.socket.remoteAddress)) return trailersOnly(stream, 7, 'Access is forbidden.');
      const taskHub = headers.taskhub;
      if (selectedHub && lower(taskHub) !== selectedHub) return trailersOnly(stream, 5, 'The task hub was not found.');
      const method = headers[':method'] === 'POST' ? headers[':path'] : undefined;
      const check = () => authorize({ schedulerId, taskHub, authorization: headers.authorization, method });
      const decision = await check();
      if (signal?.aborted || stream.destroyed || stream.closed) return;
      observe({ surface: 'durable-task-scheduler', path: headers[':path'], taskHub, outcome: decision.status });
      if (decision.status !== 'ok') return trailersOnly(stream, grpcStatus[decision.status], decision.status === 'not-found'
        ? 'The task hub was not found.' : decision.status === 'forbidden' ? 'The caller cannot perform this operation.' : 'Unauthorized.');
      const forwarded = {};
      for (const [name, value] of Object.entries(headers)) {
        if (name.startsWith(':') || ['authorization', 'connection', 'host'].includes(name)) continue;
        forwarded[name] = value;
      }
      if (selectedHub) forwarded.taskhub = selectedHub;
      const relay = upstreamSession().request({ ':method': headers[':method'], ':path': headers[':path'],
        ':scheme': 'http', ':authority': target.host, ...forwarded });
      relay.on('error', () => { if (!stream.headersSent) trailersOnly(stream, 14, 'Scheduler backend unavailable.'); else stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR); });
      let trailers;
      relay.on('response', response => {
        const out = {};
        for (const [name, value] of Object.entries(response)) if (!name.startsWith(':') || name === ':status') out[name] = value;
        if (response['grpc-status'] !== undefined) { stream.respond(out, { endStream: true }); relay.close(); return; }
        stream.respond(out, { waitForTrailers: true });
        relay.pipe(stream);
      });
      relay.on('trailers', value => { trailers = value; });
      stream.on('wantTrailers', () => {
        const out = {};
        for (const [name, value] of Object.entries(trailers ?? { 'grpc-status': '14' })) if (!name.startsWith(':')) out[name] = value;
        stream.sendTrailers(out);
      });
      stream.pipe(relay);
      const recheck = async () => {
        if ((await check()).status !== 'ok' && !stream.closed) stream.close(http2.constants.NGHTTP2_CANCEL);
      };
      if (watch) active.add(recheck);
      stream.once('close', () => { active.delete(recheck); if (!relay.closed) relay.close(http2.constants.NGHTTP2_CANCEL); });
    })().catch(() => trailersOnly(stream, 13, 'Internal error.'));
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, done); });
  const disconnect = () => { for (const item of sessions) item.destroy(); session?.destroy(); };
  signal?.addEventListener('abort', disconnect, { once: true });
  const unwatch = watch?.(() => Promise.all([...active].map(check => check())));
  return { port: server.address().port, server,
    async dispose() {
      unwatch?.();
      signal?.removeEventListener('abort', disconnect);
      disconnect();
      await new Promise(done => server.close(() => done()));
    } };
}

// Each emulator container runs on its own internal network. State is
// in memory, so it survives worker restarts but not backend disposal.
export async function createDurableTaskSchedulerBackend({ taskHubs, directory, image = durableTaskSchedulerImage, timeoutMs = 120000 }) {
  assert.ok(Array.isArray(taskHubs) && taskHubs.length > 0 && taskHubs.length <= 32
    && taskHubs.every(name => /^[A-Za-z0-9-]{1,64}$/.test(name)));
  if (directory) await requireFreeDisk(directory);
  const prefix = `gs-dts-${randomBytes(6).toString('hex')}`, network = `${prefix}-net`, name = `${prefix}-emulator`;
  let networkCreated = false, created = false;
  const deadline = Date.now() + timeoutMs;
  const docker = async args => (await exec('docker', args, { timeout: 30000, maxBuffer: 1024 * 1024 })).stdout;
  async function dispose() {
    const errors = [];
    if (created) try { await docker(['rm', '-f', name]); created = false; }
    catch (error) { if (!String(error.stderr ?? '').includes('No such container')) errors.push(error); }
    if (networkCreated) try { await docker(['network', 'rm', network]); networkCreated = false; }
    catch (error) { if (!String(error.stderr ?? '').includes('not found')) errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Durable Task Scheduler backend cleanup incomplete');
  }
  try {
    await checkBridgePolicy();
    networkCreated = true;
    await docker(['network', 'create', ...internalBridgeArgs(), '--label', 'globalstack.managed=durable-task-scheduler', ...workloadOwnerArgs(), network]);
    created = true;
    await docker(['run', '-d', '--pull', 'never', '--name', name, '--network', network,
      '--label', 'globalstack.managed=durable-task-scheduler', ...workloadOwnerArgs(), '--memory', '1g', '--cpus', '2', '--pids-limit', '512',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '-e', `DTS_TASK_HUB_NAMES=${taskHubs.join(',')}`, '-e', `Database__TaskHubNames=${taskHubs.join(',')}`, image]);
    const networks = JSON.parse(await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', name]));
    const address = networks[network]?.IPAddress;
    assert.match(address ?? '', /^\d{1,3}(?:\.\d{1,3}){3}$/);
    while (true) {
      try {
        const response = await fetch(`http://${address}:8081/healthz`, { signal: AbortSignal.timeout(1000), redirect: 'error' });
        await response.body?.cancel();
        if (response.status < 500) break;
      } catch { /* Readiness remains bounded by the deadline. */ }
      assert.equal((await docker(['inspect', '--format', '{{.State.Running}}', name])).trim(), 'true', 'DTS emulator exited during startup');
      assert.ok(Date.now() < deadline, 'DTS emulator readiness deadline exceeded');
      await new Promise(done => setTimeout(done, 500));
    }
    return { image, name, network, address, upstream: `http://${address}:8080`, taskHubs: [...taskHubs], dispose };
  } catch (error) {
    try { await dispose(); } catch { throw Object.assign(new Error('DTS backend initialization cleanup failed'), { cleanup: dispose }); }
    throw Object.assign(new Error('DTS backend initialization failed'), { cause: error });
  }
}

// The image configures hubs at startup. Isolating hubs lets new deployments keep existing state.
export function createDurableTaskSchedulerBackends({ store, directory, start = createDurableTaskSchedulerBackend }) {
  const entries = new Map(), watchers = new Set();
  let disposed = false;

  function retire(key, entry) {
    entry.controller.abort();
    return entry.closing ??= entry.pending.then(backend => backend.dispose(), error => error.cleanup?.())
      .then(() => entries.delete(key), error => { entry.closing = null; throw error; });
  }

  async function remove(id, keep) {
    id = lower(id);
    await Promise.all([...entries].map(([key, entry]) => {
      if (id === key || id === entry.schedulerId) return retire(key, entry);
      if ((!keep || keep !== entry.backend) && entry.apps.delete(id) && !entry.apps.size) return retire(key, entry);
    }));
  }

  return {
    async acquire({ appId, schedulerId, taskHub, signal, onRegister }) {
      appId = lower(appId);
      schedulerId = lower(schedulerId);
      taskHub = lower(taskHub);
      const key = `${schedulerId}/taskhubs/${taskHub}`;
      const available = () => !disposed && !signal?.aborted && store.resources.has(appId);
      assert.ok(available(), 'The scheduler backend is no longer available.');
      assert.ok(lower(store.resources.get(schedulerId)?.type) === 'microsoft.durabletask/schedulers'
        && /^[a-z0-9-]{1,64}$/.test(taskHub)
        && lower(store.resources.get(key)?.type) === 'microsoft.durabletask/schedulers/taskhubs',
      'The Function App must name a deployed task hub.');
      let entry = entries.get(key);
      if (entry?.controller.signal.aborted) {
        await retire(key, entry);
        return this.acquire({ appId, schedulerId, taskHub, signal, onRegister });
      }
      if (!entry) {
        entry = { schedulerId, apps: new Set(), controller: new AbortController() };
        entry.pending = Promise.resolve().then(() => start({ taskHubs: [taskHub], directory }))
          .then(backend => Object.assign(backend, { signal: entry.controller.signal }));
        entries.set(key, entry);
        entry.pending.catch(() => retire(key, entry)).catch(() => {});
      }
      if (!entry.apps.has(appId)) {
        entry.apps.add(appId);
        onRegister?.(() => {
          if (entries.get(key) === entry && entry.apps.delete(appId) && !entry.apps.size) return retire(key, entry);
        });
      }
      const backend = await entry.pending;
      assert.ok(available() && !entry.controller.signal.aborted && entry.apps.has(appId), 'The scheduler backend is no longer available.');
      return entry.backend = backend;
    },
    remove,
    watch(check) { watchers.add(check); return () => watchers.delete(check); },
    recheck: () => Promise.all([...watchers].map(check => check())),
    async dispose() {
      disposed = true;
      const results = await Promise.allSettled([...entries].map(([key, entry]) => retire(key, entry)));
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Durable Task Scheduler cleanup is incomplete.');
    },
  };
}
