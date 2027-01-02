import { checkBridgePolicy } from './bridge-policy.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { createSecureContext, createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import rhea from 'rhea';
import { issueHostCertificate } from '../../core/src/local-certificate.mjs';
import { DOCKER_WORKLOADS_ENV, dockerWorkloadsEnabled, requireFreeDisk } from './docker-workloads.mjs';
import { microsoftEulaAccepted, microsoftEulas, microsoftEulaSetting } from './microsoft-eula.mjs';
import { sqlServerImage } from './sql-server-image.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from './workload-owner.mjs';

/** Microsoft's official emulators and their sidecars, pinned by digest. None of them is pulled by GlobalStack itself. */
export const messagingEmulatorImages = Object.freeze({
  serviceBus: 'mcr.microsoft.com/azure-messaging/servicebus-emulator@sha256:7607008ede6fa0f9fb4f3411bd681e39b48dcbcc90bafbc15f7bca5c3d8ced4b',
  sql: sqlServerImage,
  eventHubs: 'mcr.microsoft.com/azure-messaging/eventhubs-emulator@sha256:be413f0d59541621879e6d197d73f64f3b3ac5fa45861641fdc1430252b8b44b',
  azurite: 'mcr.microsoft.com/azure-storage/azurite@sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec',
});

/** Namespaces of each kind that may run at once. Every Service Bus namespace needs its own SQL Server container. */
export const messagingNamespaceLimit = 3;

const kinds = {
  serviceBus: { label: 'Service Bus', provider: 'microsoft.servicebus', short: 'sb', managed: 'service-bus', eulas: [microsoftEulas.serviceBusEmulator, microsoftEulas.sqlServer] },
  eventHubs: { label: 'Event Hubs', provider: 'microsoft.eventhub', short: 'eh', managed: 'event-hubs', eulas: [microsoftEulas.eventHubsEmulator] },
};

/** True when both opt-ins are set: Docker workloads and Microsoft's license terms. */
export function messagingEngineEnabled(env = process.env) {
  return dockerWorkloadsEnabled(env) && microsoftEulaAccepted(env);
}

/** Why the messaging data planes are off, naming both variables. */
export function messagingDisabledMessage(label = 'Service Bus and Event Hubs', env = process.env) {
  const missing = [...(dockerWorkloadsEnabled(env) ? [] : [`${DOCKER_WORKLOADS_ENV}=1`]), ...(microsoftEulaAccepted(env) ? [] : [`${microsoftEulaSetting}=Y`])];
  return `${label} data planes run on Microsoft's official emulators, which need ${DOCKER_WORKLOADS_ENV}=1 and ${microsoftEulaSetting}=Y `
    + `(the latter accepts Microsoft's license terms: ${[microsoftEulas.serviceBusEmulator, microsoftEulas.eventHubsEmulator, microsoftEulas.sqlServer].map(item => item.url).join(', ')}). `
    + `Not set: ${missing.join(' and ')}. The namespace is a management record only.`;
}

export class MessagingEngineDisabledError extends Error {
  constructor(label, env = process.env) {
    super(messagingDisabledMessage(label, env));
    this.name = 'MessagingEngineDisabledError';
    this.code = 'GlobalStackMessagingDisabled';
  }
}

const seconds = value => {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value ?? ''));
  if (!match || value === 'P' || value === 'PT') return null;
  return Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0);
};
const iso = total => {
  const s = Math.round(total), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rest = s % 60;
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${rest || (!h && !m) ? `${rest}S` : ''}`;
};
// Values outside what the emulator accepts are clamped to its range.
const duration = (value, fallback, min, max) => iso(Math.min(max, Math.max(min, seconds(value) ?? seconds(fallback))));
const count = (value, fallback, min, max) => (Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback);

function children(store, parentId, type) {
  const prefix = `${parentId.toLowerCase()}/`;
  return [...store.resources.values()]
    .filter(item => item.type?.toLowerCase() === type && item.id.toLowerCase().startsWith(prefix) && item.id.slice(prefix.length).split('/').length === 2)
    .sort((a, b) => a.name.localeCompare(b.name));
}
const leaf = item => item.name.split('/').at(-1);

function rule(item) {
  const p = item.properties ?? {};
  const correlation = p.correlationFilter ?? {};
  const properties = String(p.filterType ?? 'SqlFilter').toLowerCase() === 'correlationfilter'
    ? { FilterType: 'Correlation', CorrelationFilter: Object.fromEntries(Object.entries({ ContentType: correlation.contentType, CorrelationId: correlation.correlationId,
      Label: correlation.label, MessageId: correlation.messageId, ReplyTo: correlation.replyTo, ReplyToSessionId: correlation.replyToSessionId,
      SessionId: correlation.sessionId, To: correlation.to, Properties: correlation.properties }).filter(([, value]) => value !== undefined && value !== null)) }
    : { FilterType: 'Sql', SqlFilter: { SqlExpression: String(p.sqlFilter?.sqlExpression ?? '1=1') } };
  if (p.action?.sqlExpression) properties.Action = { SqlExpression: String(p.action.sqlExpression) };
  return { Name: leaf(item), Properties: properties };
}

/** The Service Bus emulator configuration for the entities deployed under one namespace. Throws when the emulator's quotas are exceeded. */
export function serviceBusEmulatorConfig(store, namespaceId) {
  const queues = children(store, namespaceId, 'microsoft.servicebus/namespaces/queues');
  const topics = children(store, namespaceId, 'microsoft.servicebus/namespaces/topics');
  if (queues.length + topics.length > 50) throw new Error('The Service Bus emulator holds at most 50 queues and topics per namespace.');
  const names = new Set([...queues, ...topics].map(item => leaf(item).toLowerCase()));
  const forward = value => (typeof value === 'string' && names.has(value.toLowerCase()) ? value : '');
  const receiving = p => ({ DeadLetteringOnMessageExpiration: p.deadLetteringOnMessageExpiration === true,
    DefaultMessageTimeToLive: duration(p.defaultMessageTimeToLive, 'PT1H', 1, 3600), ForwardDeadLetteredMessagesTo: forward(p.forwardDeadLetteredMessagesTo),
    ForwardTo: forward(p.forwardTo), LockDuration: duration(p.lockDuration, 'PT1M', 5, 300), MaxDeliveryCount: count(p.maxDeliveryCount, 10, 1, 2000),
    RequiresSession: p.requiresSession === true });
  const duplicates = p => ({ DuplicateDetectionHistoryTimeWindow: duration(p.duplicateDetectionHistoryTimeWindow, 'PT20S', 20, 86400),
    RequiresDuplicateDetection: p.requiresDuplicateDetection === true });
  return { UserConfig: { Namespaces: [{ Name: 'sbemulatorns',
    Queues: queues.map(item => ({ Name: leaf(item), Properties: { ...receiving(item.properties ?? {}), ...duplicates(item.properties ?? {}) } })),
    Topics: topics.map(topic => {
      const subscriptions = children(store, topic.id, 'microsoft.servicebus/namespaces/topics/subscriptions');
      if (subscriptions.length > 50) throw new Error(`Topic ${leaf(topic)}: the Service Bus emulator holds at most 50 subscriptions per topic.`);
      const p = topic.properties ?? {};
      return { Name: leaf(topic), Properties: { DefaultMessageTimeToLive: duration(p.defaultMessageTimeToLive, 'PT1H', 1, 3600), ...duplicates(p) },
        Subscriptions: subscriptions.map(item => {
          const rules = children(store, item.id, 'microsoft.servicebus/namespaces/topics/subscriptions/rules');
          return { Name: leaf(item), Properties: receiving(item.properties ?? {}), ...(rules.length ? { Rules: rules.map(rule) } : {}) };
        }) };
    }) }], Logging: { Type: 'Console' } } };
}

/** The Event Hubs emulator configuration for the event hubs and consumer groups deployed under one namespace. */
export function eventHubsEmulatorConfig(store, namespaceId) {
  const hubs = children(store, namespaceId, 'microsoft.eventhub/namespaces/eventhubs');
  if (hubs.length > 10) throw new Error('The Event Hubs emulator holds at most 10 event hubs per namespace.');
  return { UserConfig: { NamespaceConfig: [{ Type: 'EventHub', Name: 'emulatorNs1', Entities: hubs.map(hub => {
    const groups = children(store, hub.id, 'microsoft.eventhub/namespaces/eventhubs/consumergroups').filter(item => leaf(item).toLowerCase() !== '$default');
    if (groups.length > 19) throw new Error(`Event hub ${leaf(hub)}: the Event Hubs emulator holds at most 20 consumer groups per event hub, $Default included.`);
    const p = hub.properties ?? {};
    return { Name: leaf(hub), PartitionCount: count(p.partitionCount ?? p.partitionIds?.length, 2, 1, 32), ConsumerGroups: groups.map(item => ({ Name: leaf(item) })) };
  }) }], LoggingConfig: { Type: 'Console' } } };
}

/** Kind and namespace ID for a Service Bus or Event Hubs resource ID, or null for any other resource. */
export function messagingNamespaceOf(resourceId) {
  const match = /^(\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/(microsoft\.servicebus|microsoft\.eventhub)\/namespaces\/([^/]+))(\/.*)?$/i.exec(String(resourceId ?? ''));
  if (!match) return null;
  const kind = match[2].toLowerCase() === 'microsoft.servicebus' ? 'serviceBus' : 'eventHubs';
  return { kind, namespaceId: match[1], name: match[3].toLowerCase(), child: match[4] ?? null };
}

const entityTypes = new Set(['queues', 'topics', 'topics/subscriptions', 'topics/subscriptions/rules', 'eventhubs', 'eventhubs/consumergroups']);
const childType = child => child?.split('/').filter((_, index) => index % 2 === 1).join('/').toLowerCase();

const defaultDocker = (exec => async (args, options = {}) => (await exec('docker', args, { timeout: 60000, maxBuffer: 1 << 20, ...options })).stdout)(promisify(execFile));

async function defaultProbe({ address }) {
  try {
    const response = await fetch(`http://${address}:5300/health`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

/**
 * Runs Microsoft's Service Bus and Event Hubs emulators for namespaces deployed through ARM. Each namespace gets its own
 * emulator on an internal Docker network, started when the namespace is created. GlobalStack forwards AMQP to it from a
 * loopback port of the namespace and, when a signing key is available, from one TLS listener that routes by the Azure host name.
 * With either opt-in missing, nothing is started and every namespace stays a management record.
 */
export function createMessagingEngine({ store, directory, host = '127.0.0.1', signingKey = () => null, env = process.env,
  recordConnection,
  docker = defaultDocker, probe = defaultProbe, backendPorts = { amqp: 5672, kafka: 9092 }, startTimeoutMs = 300000, debounceMs = 750,
  log = message => console.log(message), report = message => console.error(message), checkBridge = checkBridgePolicy, checkDisk = requireFreeDisk } = {}) {
  const enabled = messagingEngineEnabled(env);
  const namespaces = new Map();
  const warned = new Set();
  const removals = new Set();
  const sockets = new Set();
  let disposed = false;

  // Connections that cannot be served get an AMQP close with the reason, which SDKs surface as the error message.
  const failures = rhea.create_container({ id: 'globalstack-messaging' });
  failures.sasl_server_mechanisms.enable_anonymous();
  failures.sasl_server_mechanisms.MSSBCBS = () => ({ outcome: undefined, username: undefined, start() { this.outcome = true; this.username = 'cbs'; } });
  failures.on('connection_open', context => context.connection.close(context.connection.globalstackError));
  for (const name of ['connection_error', 'error', 'disconnected']) failures.on(name, () => {});
  function failClosed(socket, description, condition = 'amqp:not-found') {
    socket.resume();
    const connection = failures.create_connection({});
    connection.globalstackError = { condition, description: String(description).slice(0, 1000) };
    connection.accept(socket);
    setTimeout(() => socket.destroy(), 5000).unref();
  }

  function track(set, socket) { set.add(socket); socket.once('close', () => set.delete(socket)); }

  async function forward(record, socket, protocol, evidence) {
    socket.pause();
    track(sockets, socket);
    socket.on('error', () => socket.destroy());
    let address;
    try {
      let timer;
      address = await Promise.race([record.ready, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The emulator did not become ready in time.')), startTimeoutMs); })])
        .finally(() => clearTimeout(timer));
    } catch (error) {
      if (protocol === 'amqp' && !socket.destroyed) failClosed(socket, `${kinds[record.kind].label} namespace ${record.name} is not available: ${error.message}`, 'amqp:internal-error');
      else socket.destroy();
      return;
    }
    if (socket.destroyed) return;
    const upstream = connect({ host: address, port: backendPorts[protocol] });
    track(record.sockets, socket); track(record.sockets, upstream);
    upstream.on('error', () => { upstream.destroy(); socket.destroy(); });
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    upstream.once('connect', () => {
      if (socket.destroyed) return upstream.destroy();
      evidence?.(null, null, true);
      socket.pipe(upstream).pipe(socket);
      socket.resume();
    });
  }

  async function listener(record, protocol) {
    const server = createServer(socket => {
      const evidence = recordConnection?.(socket, protocol, protocol, record.id);
      if (evidence === null) return socket.destroy();
      track(record.clients, socket);
      forward(record, socket, protocol, evidence);
    });
    server.maxConnections = 64;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, () => { server.off('error', reject); resolve(); }); });
    return server;
  }

  const contexts = new Map();
  const amqpsServer = enabled ? createTlsServer({
    handshakeTimeout: 5000,
    SNICallback(servername, callback) {
      const name = String(servername ?? '').toLowerCase(), key = signingKey();
      if (!key || !/^[a-z0-9-]{1,50}\.servicebus\.windows\.net$/.test(name)) return callback(new Error('No certificate for this name'));
      // Issuing a certificate is synchronous work. Names that are not deployed get one each, so the client can read the
      // refusal, until the cache is full; after that they share one.
      const deployed = [...namespaces.values()].some(record => `${record.name}.servicebus.windows.net` === name);
      const known = deployed || contexts.has(name) || contexts.size < 200 ? name : 'unknown.servicebus.windows.net';
      if (!contexts.has(known)) contexts.set(known, createSecureContext(issueHostCertificate({ host: known, signingKey: key })));
      callback(null, contexts.get(known));
    },
  }, socket => {
    const evidence = recordConnection?.(socket, 'amqp', 'amqps');
    if (evidence === null) return socket.destroy();
    socket.on('error', () => socket.destroy());
    const name = String(socket.servername ?? '').toLowerCase().replace(/\.servicebus\.windows\.net$/, '');
    const matches = [...namespaces.values()].filter(record => record.name === name);
    if (matches.length !== 1) {
      failClosed(socket, matches.length ? `Both a Service Bus and an Event Hubs namespace are named ${name}; use the namespace's loopback AMQP port.`
        : `No Service Bus or Event Hubs namespace named ${name} is deployed in GlobalStack.`);
      return;
    }
    evidence?.(matches[0].id);
    forward(matches[0], socket, 'amqp', evidence);
  }) : null;
  if (amqpsServer) amqpsServer.maxConnections = 256;

  function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    promise.catch(() => {});
    return { promise, resolve, reject };
  }

  function configFor(record) {
    return record.kind === 'serviceBus' ? serviceBusEmulatorConfig(store, record.id) : eventHubsEmulatorConfig(store, record.id);
  }

  const run = (record, task) => {
    record.queue = record.queue.then(task).catch(error => {
      if (record.removed) return;
      const detail = String(error?.message ?? error).slice(0, 600);
      // A failed docker command names host paths and containers; clients and the health output get a short reason.
      record.state = 'failed'; record.error = error?.cmd ? 'The emulator container could not be started; see the GlobalStack log.' : detail;
      record.pending.reject(new Error(record.error));
      report(`[globalstack] ${kinds[record.kind].label} namespace ${record.name} is not available: ${detail}`);
    });
    return record.queue;
  };

  async function containerAddress(record, name) {
    const networks = JSON.parse(await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', name]));
    const address = networks?.[record.network]?.IPAddress;
    assert.match(address ?? '', /^\d{1,3}(?:\.\d{1,3}){3}$/, 'Docker returned no address for the emulator');
    return address;
  }

  const labels = record => ['--label', `globalstack.managed=${kinds[record.kind].managed}`, ...workloadOwnerArgs()];

  // Docker never pulls here: a missing image is an error that names the command to run.
  async function start(record, name, image, args) {
    record.containers.add(name);
    try {
      await docker(['run', '-d', '--pull', 'never', '--name', name, '--network', record.network, ...labels(record), ...args, image],
        { env: { ...process.env, MSSQL_SA_PASSWORD: record.password } });
    } catch (error) {
      if (!/No such image|Unable to find image/i.test(String(error.stderr ?? error.message))) throw error;
      throw new Error(`The image ${image} is not in the local Docker image store. GlobalStack does not pull images: run "docker pull ${image}", then deploy the namespace again.`);
    }
  }

  async function startSidecar(record) {
    await checkDisk(directory);
    await checkBridge();
    if (!record.networkCreated) {
      // Never adopt an unrelated bridge after a name collision.
      await docker(['network', 'create', ...internalBridgeArgs(), ...labels(record), record.network]);
      record.networkCreated = true;
    }
    if (record.containers.has(record.sidecar)) await docker(['rm', '-f', record.sidecar]).catch(() => {});
    if (record.kind === 'serviceBus') await start(record, record.sidecar, messagingEmulatorImages.sql, ['--memory', '2g', '-e', 'ACCEPT_EULA=Y', '-e', 'MSSQL_SA_PASSWORD']);
    else await start(record, record.sidecar, messagingEmulatorImages.azurite, ['--memory', '512m']);
    record.sidecarStarted = true;
  }

  const local = ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host;
  const connectionString = record => `Endpoint=sb://${local}:${record.amqp.address().port};SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`;

  // The emulators read their entities once at start, so a change to them replaces the emulator container. The sidecar stays.
  async function apply(record) {
    for (;;) {
      if (record.removed) return;
      const config = JSON.stringify(configFor(record));
      if (config === record.applied && record.state === 'ready') return;
      if (!record.admitted) {
        if ([...namespaces.values()].filter(item => item.kind === record.kind && item.admitted).length >= messagingNamespaceLimit) {
          throw new Error(`GlobalStack runs at most ${messagingNamespaceLimit} ${kinds[record.kind].label} namespaces at once. Delete one, then deploy this one again.`);
        }
        record.admitted = true;
      }
      record.amqp ??= await listener(record, 'amqp');
      if (record.kind === 'eventHubs') record.kafka ??= await listener(record, 'kafka');
      if (record.state !== 'starting') { record.state = 'starting'; record.pending = deferred(); record.ready = record.pending.promise; }
      for (const socket of record.sockets) socket.destroy();
      if (!record.sidecarStarted) await startSidecar(record);
      await docker(['rm', '-f', record.emulator]).catch(() => {});
      await writeFile(record.configFile, config, { mode: 0o644 });
      await start(record, record.emulator, record.kind === 'serviceBus' ? messagingEmulatorImages.serviceBus : messagingEmulatorImages.eventHubs, ['--memory', '1g', '-e', 'ACCEPT_EULA=Y',
        ...(record.kind === 'serviceBus'
          ? ['-e', `SQL_SERVER=${record.sidecar}`, '-e', 'MSSQL_SA_PASSWORD', '-e', 'SQL_WAIT_INTERVAL=5', '-e', 'EMULATOR_HTTP_PORT=5300',
            '-v', `${record.configFile}:/ServiceBus_Emulator/ConfigFiles/Config.json:ro`]
          : ['-e', `BLOB_SERVER=${record.sidecar}`, '-e', `METADATA_SERVER=${record.sidecar}`, '-v', `${record.configFile}:/Eventhubs_Emulator/ConfigFiles/Config.json:ro`])]);
      const address = await containerAddress(record, record.emulator);
      const deadline = Date.now() + startTimeoutMs;
      let changed = false;
      while (!changed && !(await probe({ kind: record.kind, address }))) {
        if (record.removed) return;
        const running = (await docker(['inspect', '--format', '{{.State.Running}}', record.emulator])).trim();
        if (running !== 'true') throw new Error('The emulator container exited during startup; see "docker logs ' + record.emulator + '".');
        if (Date.now() > deadline) throw new Error('The emulator did not become ready in time.');
        await new Promise(done => setTimeout(done, 1000));
        // Entities deployed while the emulator was starting: start over with them instead of finishing a start that is already stale.
        changed = JSON.stringify(configFor(record)) !== config;
      }
      if (changed) continue;
      if (record.removed) return;
      record.applied = config; record.address = address; record.state = 'ready'; record.error = null;
      record.pending.resolve(address);
      log(`[globalstack] ${kinds[record.kind].label} namespace ${record.name} is ready: AMQP at ${record.name}.servicebus.windows.net`
        + `${amqpsServer?.listening ? ` (TLS port ${amqpsServer.address().port})` : ''} and with the connection string "${connectionString(record)}"`
        + `${record.kafka ? `; Kafka at ${local}:${record.kafka.address().port}` : ''}.`);
      return;
    }
  }

  async function remove(record) {
    record.removed = true;
    clearTimeout(record.timer);
    record.pending.reject(new Error('The namespace was deleted.'));
    await record.queue;
    const closed = [record.amqp, record.kafka].filter(Boolean).map(server => new Promise(resolve => server.close(resolve)));
    for (const socket of [...record.clients, ...record.sockets]) socket.destroy();
    await Promise.all(closed);
    const errors = [];
    for (const name of [...record.containers].reverse()) {
      try { await docker(['rm', '-f', name]); }
      catch (error) { if (!String(error.stderr ?? '').includes('No such container')) errors.push(error); }
    }
    if (record.networkCreated) {
      try { await docker(['network', 'rm', record.network]); }
      catch (error) { if (!String(error.stderr ?? '').includes('not found')) errors.push(error); }
    }
    await rm(record.configFile, { force: true });
    if (errors.length) throw new AggregateError(errors, `${kinds[record.kind].label} namespace ${record.name} cleanup is incomplete`);
  }

  async function create(target) {
    const prefix = `gs-${kinds[target.kind].short}-${randomBytes(6).toString('hex')}`;
    const record = { ...target, id: target.namespaceId, prefix, network: `${prefix}-net`, sidecar: `${prefix}-${target.kind === 'serviceBus' ? 'sql' : 'azurite'}`,
      emulator: `${prefix}-emulator`, configFile: join(directory, `${prefix}-config.json`), password: `Gs!${randomBytes(24).toString('hex')}`,
      containers: new Set(), sockets: new Set(), clients: new Set(), state: 'starting', error: null, applied: null, address: null, networkCreated: false, sidecarStarted: false, admitted: false,
      removed: false, timer: null, queue: Promise.resolve(), pending: deferred() };
    record.ready = record.pending.promise;
    namespaces.set(target.namespaceId.toLowerCase(), record);
    return run(record, async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // A template deploys the entities right after the namespace; waiting for them saves an emulator restart.
      await new Promise(done => setTimeout(done, debounceMs));
      await apply(record);
    });
  }

  function schedule(record) {
    clearTimeout(record.timer);
    record.timer = setTimeout(() => run(record, () => apply(record)), debounceMs);
    record.timer.unref?.();
  }

  function idOf({ resource, providerRoute }) {
    if (resource?.id) return resource.id;
    if (!providerRoute) return null;
    return `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/${providerRoute.providerNamespace}/${providerRoute.typePath}`;
  }

  return {
    enabled,
    amqpsServer,
    /** Called for every resource the runtime registers. Returns a promise for tests; callers do not wait on it. */
    sync(input) {
      const target = messagingNamespaceOf(idOf(input));
      if (!target || disposed) return null;
      if (!enabled) {
        if (!target.child && !warned.has(target.namespaceId.toLowerCase())) {
          warned.add(target.namespaceId.toLowerCase());
          report(`[globalstack] ${kinds[target.kind].label} namespace ${target.name}: ${messagingDisabledMessage(kinds[target.kind].label, env)}`);
        }
        return null;
      }
      const record = namespaces.get(target.namespaceId.toLowerCase());
      if (!target.child) {
        if (!record) return create(target);
        // Deploying a failed namespace again retries it.
        if (record.state === 'failed') schedule(record);
        return null;
      }
      if (record && entityTypes.has(childType(target.child))) schedule(record);
      return null;
    },
    unsync(input) {
      const target = messagingNamespaceOf(idOf(input));
      if (!target || !enabled) return null;
      const record = namespaces.get(target.namespaceId.toLowerCase());
      if (!record) return null;
      if (!target.child) {
        namespaces.delete(target.namespaceId.toLowerCase());
        const removal = remove(record).catch(error => report(`[globalstack] ${error.message}: ${error.errors?.map(item => item.message).join('; ') ?? ''}`))
          .finally(() => removals.delete(removal));
        removals.add(removal);
        return removal;
      }
      if (entityTypes.has(childType(target.child))) schedule(record);
      return null;
    },
    /** Endpoint of a namespace's emulator for local clients. Throws when the engine is off or the namespace is not running. */
    endpoint(namespaceId) {
      const target = messagingNamespaceOf(namespaceId);
      if (!enabled) throw new MessagingEngineDisabledError(target ? kinds[target.kind].label : undefined, env);
      const record = namespaces.get(String(namespaceId).toLowerCase());
      if (!record?.amqp) throw new Error(`The namespace ${target?.name ?? namespaceId} has no running emulator.`);
      return { state: record.state, host, amqpPort: record.amqp.address().port, ...(record.kafka ? { kafkaPort: record.kafka.address().port } : {}) };
    },
    /** Waits until pending entity changes are applied. */
    async settled(namespaceId) {
      const record = namespaces.get(String(namespaceId).toLowerCase());
      if (!record) return;
      if (record.timer) { clearTimeout(record.timer); record.timer = null; run(record, () => apply(record)); }
      await record.queue;
    },
    describe() {
      if (!enabled) return null;
      return { amqpsPort: amqpsServer?.listening ? amqpsServer.address().port : null,
        namespaces: [...namespaces.values()].map(record => ({ name: record.name, kind: record.kind, state: record.state,
          ...(record.error ? { error: record.error } : {}), ...(record.amqp?.listening ? { amqpPort: record.amqp.address().port, connectionString: connectionString(record) } : {}),
          ...(record.kafka?.listening ? { kafkaPort: record.kafka.address().port } : {}) })) };
    },
    async dispose() {
      disposed = true;
      for (const socket of sockets) socket.destroy();
      const records = [...namespaces.values()];
      namespaces.clear();
      const results = await Promise.allSettled(records.map(remove));
      await Promise.allSettled([...removals]);
      const failed = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failed.length) throw new AggregateError(failed, 'Messaging emulator cleanup is incomplete');
    },
  };
}
