import { AsyncLocalStorage } from 'node:async_hooks';
import { runtimeSnapshots } from './runtime-snapshots.mjs';
import { snapshotRoute } from './snapshot-route.mjs';
import { createWorld, WorldStartError } from './world.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { storedRecordBytes } from '../../packages/core/src/stored-records.mjs';
import { ensureLocalCertificate, localCertificateNames, sqlCertificateNames } from '../../packages/core/src/local-certificate.mjs';
import { Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { attachAzureProxy, proxyTrustBundle } from './azure-proxy.mjs';
import { loadPostgres } from '../../packages/azure-data-plane/src/postgres-client.mjs';
import { createCosmosItemStore } from '../../packages/azure-data-plane/src/cosmos-item-store.mjs';
import { generateLocalCertificate } from '../../packages/azure-data-plane/src/iot-hub-mqtt.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { dockerWorkloadsEnabled, minimumFreeDiskBytes } from '../../packages/azure-data-plane/src/docker-workloads.mjs';
import { configuredHost, configuredPort, endpointDefinition, listenerDefinitions, redisSettings, sqlSettings } from './endpoints.mjs';
import { installCrashRecord } from './crash.mjs';
import { evaluationProfile } from './evaluation-profile.mjs';
import { createGrader, graderSettings } from './grader.mjs';
import { createPrivateStorageProbe } from './private-storage-probe.mjs';
import { createRequestGate, gateSettings } from './request-gate.mjs';
import { replaceState } from '../../packages/azure-control-plane/src/state-endpoint.mjs';
import { restoreVaultRecovery, serializePrivateState } from '../../packages/core/src/state-directory.mjs';
import { parseState, serializeState } from '../../packages/core/src/state-format.mjs';
import { exportPolicyState, importPolicyState } from '../../packages/azure-control-plane/src/azure-policy.mjs';
import { deserialize, serialize } from 'node:v8';
import { globalstackVersion } from '../../packages/core/src/version.mjs';
import { createOutboundPolicy, outboundSettings, setOutboundPolicy } from '../../packages/azure-data-plane/src/outbound-policy.mjs';

let graderConfig = null, profile = null, gate = null, maxRecordBytes = null;
try { graderConfig = graderSettings(); profile = evaluationProfile(); gate = graderConfig ? createRequestGate(gateSettings()) : null; maxRecordBytes = graderConfig ? storedRecordBytes() : null; } catch (error) { console.error(error.message); process.exit(1); }

// Ports stay the same from one world to the next, also when the first one asked for a free port.
const bound = new Map();
// Calls to destinations that deployed resources name go through this policy. Destinations named by settings do not.
let outboundPolicy = null;
try {
  outboundPolicy = createOutboundPolicy({ ...outboundSettings(),
    graderPorts: () => (graderConfig ? [bound.get('grader') ?? configuredPort('grader')].filter(port => port > 0) : []),
    ownPorts: () => [...bound.values()] });
} catch (error) { console.error(error.message); process.exit(1); }
setOutboundPolicy(outboundPolicy);

// Settings and files are read once. Everything the emulator holds while it runs lives in a "world" built from them:
// the resource store, the data planes, the directory, and the servers that answer for them. A reset or a
// restore builds a new one the way a start does, disconnects the clients of the old one and disposes it, so no state has to be cleared piece by piece.
const jsonFile = async name => (process.env[name] ? JSON.parse(await readFile(process.env[name], 'utf8')) : null);
const entraDomain = process.env.GLOBALSTACK_ENTRA_TENANT_DOMAIN ?? 'globalstack.onmicrosoft.com';
// External federated issuers come from a JSON file of [{ issuer, jwks }].
const externalIssuers = await jsonFile('GLOBALSTACK_ENTRA_EXTERNAL_ISSUERS_FILE') ?? [];
const nativeFunctionsWorkers = await jsonFile('GLOBALSTACK_FUNCTIONS_WORKERS_FILE') ?? [];
const trustFiles = {
  storage: await jsonFile('GLOBALSTACK_STORAGE_TOKEN_TRUSTS_FILE') ?? [],
  keyVault: await jsonFile('GLOBALSTACK_KEY_VAULT_TOKEN_TRUSTS_FILE') ?? [],
  search: await jsonFile('GLOBALSTACK_SEARCH_TOKEN_TRUSTS_FILE') ?? [],
  cognitive: await jsonFile('GLOBALSTACK_COGNITIVE_TOKEN_TRUSTS_FILE') ?? [],
  appInsights: await jsonFile('GLOBALSTACK_APP_INSIGHTS_TOKEN_TRUSTS_FILE'),
  databricks: await jsonFile('GLOBALSTACK_DATABRICKS_TOKEN_TRUSTS_FILE') ?? [],
  cosmos: process.env.GLOBALSTACK_COSMOS_POSTGRES_URL ? await jsonFile('GLOBALSTACK_COSMOS_TOKEN_TRUSTS_FILE') ?? [] : [],
};
const localTlsDirectory = process.env.GLOBALSTACK_TLS_DIR ?? join(homedir(), '.globalstack', 'tls');
const sqlEnabled = sqlSettings(), redisEnabled = redisSettings();
const engineTls = sqlEnabled || redisEnabled ? await ensureLocalCertificate(localTlsDirectory, {
  names: [...(sqlEnabled ? sqlCertificateNames : localCertificateNames),
    ...(redisEnabled ? ['*.redis.localhost', '*.redis.cache.windows.net'] : [])],
}) : null;
const sqlTls = sqlEnabled ? engineTls : null, redisTls = redisEnabled ? engineTls : null;
// With Docker workloads enabled, apps that name a local container image run, and storage accepts their identity tokens.
if (dockerWorkloadsEnabled()) {
  try { minimumFreeDiskBytes(); } catch (error) { console.error(error.message); process.exit(1); }
}
const workloadDirectory = dockerWorkloadsEnabled() ? await mkdtemp(join(tmpdir(), 'globalstack-workloads-')) : null;
const stateSaveSeconds = Number(process.env.GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS ?? 30);
const stateGenerator = `globalstack-azure/${process.env.npm_package_version ?? 'local'}`;
// The management port answers before the grader, HTTPS and proxy listeners are open.
let started = false;
let tlsListener = null, iotHubTls = null, cosmosPool = null, cosmosItems = null;
const tlsRequested = ![undefined, '', 'off'].includes(process.env.GLOBALSTACK_TLS_PORT);

const notReset = () => [
  ...(cosmosItems ? ['Cosmos DB items in the PostgreSQL backend'] : []),
  ...(dockerWorkloadsEnabled() ? ['Containers and volumes of Docker workloads whose removal the resource deletion did not complete'] : []),
];
// A snapshot is the state document plus private in-memory stores. What a reset clears and a snapshot does not hold is named here.
const notCaptured = () => [
  world.directory ? 'Issued Entra tokens and signing keys: a restore starts with new keys'
    : 'Entra directory objects created through Microsoft Graph, issued tokens and signing keys: a restore starts a new directory with new keys',
  ...runtimeSnapshots(world.runtime).missing,
  'Databricks workspace contents',
  ...(sqlTls ? ['Azure SQL tables and rows'] : []),
  ...(redisTls ? ['Redis cache data'] : []),
  'Run history of Logic Apps workflows, Data Factory pipelines and migrations',
  'Unfinished registry uploads, pending Event Grid deliveries and diagnostics, Event Hubs events, IoT Hub devices, Search indexers and data sources',
  'Management operation IDs handed out for polling; a resource that was still provisioning continues when it is next read',
  'Runtime state kept beside the resources, such as virtual machine power states, scale set instances, stopped container groups and Container Apps revision history',
  'Resolved bodies of deployment steps',
  'Recorded flows of the local portal',
  'Messages held by the Service Bus and Event Hubs emulators',
  ...notReset(),
];

let world = null;
// A stop waits for a replacement under way, so that it saves and closes one complete world, and none starts after it.
let replacing = null, stopping = null, underWay = false;
const replace = options => {
  underWay = true;
  return replacing = replaceWorld(options).finally(() => { underWay = false; });
};
// RSA pairs of keys first used after a snapshot, by the snapshot's data, so that they go when the grader drops it.
const snapshotPairs = new WeakMap();
function capture() {
  const warnings = [];
  // Ended before their time, so that the saved Azure activity log has the removal of what the saved resources lack.
  world.store.endDeletions();
  const dataPlanes = world.collectWarnings(warnings, () => world.stateContents.export());
  const data = serialize({ document: serializePrivateState(world.store, { generator: stateGenerator, dataPlanes }), policy: exportPolicyState(world.store),
    sections: runtimeSnapshots(world.runtime).capture(warnings), activityLog: world.runtime.activityLogStore.records,
    directory: world.directory?.captureSnapshot() });
  snapshotPairs.set(data, world.runtime.keyVaultRouter.pendingPairs(message => warnings.push(message)));
  return { data, resources: world.store.resourceGroups.size + world.store.resources.size + world.store.deployments.size, warnings };
}
async function restore(data, restartLog, keep) {
  const snapshot = deserialize(data);
  parseState(snapshot.document);
  return replace({ restartLog, saved: snapshot, pairs: snapshotPairs.get(data), keep });
}
// Optional grader interface for evaluations: a listener agents cannot reach that reads what the agent-facing listeners did.
const grader = graderConfig ? createGrader({
  settings: graderConfig, profile: profile?.name ?? null, store: () => world.store, version: globalstackVersion, outbound: () => outboundPolicy.summary(),
  probe: createPrivateStorageProbe({ store: () => world.store, router: () => world.runtime.storageRouter }),
  closeIdle: () => { for (const server of [...Object.values(world.servers), world.tlsServer]) server?.closeIdleConnections?.(); },
  features: () => ({ dockerWorkloads: dockerWorkloadsEnabled(), statePersistence: Boolean(world.stateDirectory), tls: Boolean(tlsListener), azureProxy: Boolean(tlsListener?.proxy),
    cosmos: Boolean(cosmosItems), entraDataPlaneTrust: Boolean(world.directory) || process.env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST === 'true', agentAdmin: graderConfig.allowAgentAdmin }),
  reset: { notReset, run: restartLog => replace({ restartLog }) },
  snapshots: { notCaptured, captured: () => ['search-indexes', 'digital-twins-graph', ...runtimeSnapshots(world.runtime).supported], capture, restore },
}) : null;
// A restore builds a world that outlives the request which asked for it, so it must not run in the context of that request.
const outsideRequest = AsyncLocalStorage.snapshot();
const localRoute = snapshotRoute({ closed: Boolean(grader), capture, notCaptured, notReset,
  restore: (data, socket) => outsideRequest(() => restore(data, () => {}, socket)) });

// Keep ordinary HTTP ports reserved between episodes. Releasing an ephemeral
// listener lets a concurrent client or worker claim its port before we rebind.
const retained = new Map();
function retainHttp(name, server, owner) {
  const entry = { server, owner };
  retained.set(name, entry);
  server.on('connection', socket => {
    const current = entry.owner;
    if (!current) return socket.destroy();
    current.sockets.add(socket);
    socket.once('close', () => current.sockets.delete(socket));
  });
}

async function bind(world, key, server, port, host, decorate) {
  const rebinding = bound.has(key);
  if (world && server instanceof HttpServer && !server.listenerCount('upgrade') &&
      server.listenerCount('connection') === 1 && server.listenerCount('request') === 1) {
    retainHttp(key, server, world);
  } else server.on('connection', socket => { world?.sockets.add(socket); socket.once('close', () => world?.sockets.delete(socket)); });
  if (world && (server instanceof HttpServer || key === 'tls')) gate?.watch(server);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await new Promise((resolve, reject) => {
        // The failed listener is named so callers can say which variable moves it.
        const ready = () => { server.removeListener('error', fail); resolve(); };
        const fail = error => {
          server.removeListener('listening', ready);
          reject(Object.assign(error, { port, address: host, ...decorate }));
        };
        server.once('error', fail);
        server.listen(bound.get(key) ?? port, host, ready);
      });
      break;
    } catch (error) {
      // The port was this process's a moment ago, so a short wait is enough when the system has not released it yet.
      if (!rebinding || error.code !== 'EADDRINUSE' || attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  bound.set(key, server.address().port);
}
const listen = (world, name, server = world.servers[name]) => bind(world, name, server, configuredPort(name), configuredHost(name), { globalstackEndpoint: name });

async function openListeners(world, { initial = false } = {}) {
  if (initial && world.servers.iotHubMqtt) {
    try { await listen(world, 'iotHubMqtt'); }
    catch (error) {
      console.error(`[globalstack] IoT Hub MQTT endpoint not started: ${error.message}`);
      delete world.servers.iotHubMqtt;
      iotHubTls = null;
    }
  }
  await Promise.all(Object.keys(world.servers).filter(name => !world.servers[name].listening).map(name => listen(world, name)));
  if (world.servers.imds) world.runtime.computeRuntime?.setImdsEndpoint(`http://host.docker.internal:${world.servers.imds.address().port}`);
}

// The HTTPS management listener serves the same handler as the plain one, so storage and Key Vault hostnames under .localhost work on it too.
async function openTls(world) {
  if (!tlsListener) return;
  const { material } = tlsListener, arm = world.servers.arm, host = configuredHost('arm');
  const server = createHttpsServer({ key: material.key, cert: material.cert, requestTimeout: 30_000, headersTimeout: 10_000 }, arm.listeners('request')[0]);
  await bind(world, 'tls', server, tlsListener.port, host, { globalstackTls: true });
  world.tlsServer = server;
  tlsListener.port = server.address().port;
  // GLOBALSTACK_AZURE_PROXY=on also makes the management port an HTTPS proxy that answers for Azure hostnames. "strict" never forwards to another host.
  if (tlsListener.proxy) {
    attachAzureProxy(arm, { key: material.key, handler: arm.listeners('request')[0], localPort: () => arm.address().port,
      handlerFor: name => world.servers[name]?.listeners('request')[0] ?? null, passThrough: tlsListener.proxy.passThrough !== false, outboundPolicy,
      onTunnel: socket => gate?.hold(socket) });
  }
}
const tlsDescription = () => (tlsListener
  ? { port: tlsListener.port, certificateFile: tlsListener.certificateFile, trustFile: tlsListener.trustFile, ...(tlsListener.proxy ? { proxy: tlsListener.proxy } : {}) } : null);

// `keep` is the socket of a request that is answered after its world is gone.
async function closeListeners(world, { resetting = false, keep = null } = {}) {
  const servers = [...Object.values(world.servers), ...(world.tlsServer ? [world.tlsServer] : [])];
  const reserved = new Set();
  if (resetting) {
    for (const entry of retained.values()) {
      entry.owner = null;
      entry.server.removeAllListeners('request');
      entry.server.removeAllListeners('connect');
      reserved.add(entry.server);
    }
  }
  const closed = servers.filter(server => !reserved.has(server)).map(server => new Promise(resolve => {
    server.close(resolve);
    if (server === keep?.server) resolve();
  }));
  // Open streams, such as the portal event feed or a device connection, would otherwise keep a server from closing.
  // The HTTPS listener tracks the TCP connection under the TLS one.
  for (const socket of world.sockets) if (socket !== keep && socket !== keep?._parent) socket.destroy();
  for (const server of servers) if (server !== keep?.server) server.closeAllConnections?.();
  await Promise.all(closed);
}

/** Unregisters every resource, which releases what the data planes of a world hold: timers, workers and containers. */
async function discardWorld({ store, runtime, dispose }) {
  const warnings = [];
  try {
    const removed = await replaceState({ store, document: serializeState(new ResourceStore({ subscriptionId: store.subscriptionId })),
      onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
    warnings.push(...removed.warnings);
  } catch (error) { warnings.push(`Cleanup: ${error.message}`); }
  await dispose().catch(error => warnings.push(`Cleanup: ${error.message}`));
  return warnings;
}

/** A world that is empty or holds a saved snapshot, already written to the state directory. */
async function buildWorld(saved, pairs, warnings) {
  const next = await createWorld(worldContext);
  try {
    if (saved) {
      const azureLog = next.runtime.activityLogStore;
      // Registering the saved resources would log a write for each of them. The saved log is put back instead.
      azureLog.emit = () => null;
      try {
        const loaded = await replaceState({ store: next.store, document: saved.document, onResourcePut: next.runtime.syncResource, onResourceDelete: next.runtime.unsyncResource,
          contents: { import: planes => next.collectWarnings(warnings, () => next.stateContents.import(planes)) } });
        restoreVaultRecovery(next.store, saved.document);
        warnings.push(...loaded.warnings);
      } finally { delete azureLog.emit; }
      azureLog.records = saved.activityLog;
      importPolicyState(next.store, saved.policy);
      runtimeSnapshots(next.runtime).restore(saved.sections, warnings);
      next.runtime.keyVaultRouter.restorePendingPairs(pairs);
      next.directory?.restoreSnapshot(saved.directory);
    }
    await next.stateDirectory?.save();
    return next;
  } catch (error) {
    await discardWorld(next);
    throw error;
  }
}

/** Ends the process with a crash record, because no complete state is left to serve. The state file is not touched. */
function abandon(message, cause) {
  setImmediate(() => { throw new Error(`${message}: ${cause.message}. Start the emulator again.`, { cause }); });
  return new Promise(() => {});
}

/**
 * Replaces the current world with a new one, empty or holding a saved snapshot. The old one stays in use, and in the state
 * file, until the new one is complete, so nothing changed when this throws. Where the old one has to go first, a failure
 * after that ends the process.
 */
async function replaceWorld({ restartLog, saved = null, pairs, keep = null }) {
  if (stopping) throw new Error('The emulator is stopping.');
  const old = world, warnings = [];
  // An AKS cluster has its containers, and a PostgreSQL or MySQL database its database on the backend server, under a name made
  // from the resource. Two worlds with the same one would share it, and discarding either would take it from the other.
  const oldFirst = dockerWorkloadsEnabled()
    || Boolean(saved) && [...old.store.resources.values()].some(({ type }) => /^Microsoft\.DBfor(PostgreSQL|MySQL)\/flexibleServers\/databases$/i.test(type));
  let next = null;
  old.stateDirectory?.stop();
  await old.stateDirectory?.idle();
  try {
    if (oldFirst) await old.stateDirectory?.ensureWritable();
    else next = await buildWorld(saved, pairs, warnings);
  } catch (error) {
    old.startSaving();
    throw error;
  }
  if (oldFirst) await old.stateDirectory?.save().catch(error => console.error(`Could not save ${old.stateDirectory.file}: ${error.message}`));
  try {
    await closeListeners(old, { resetting: true, keep });
    // With nothing to serve in between, a stop has nothing to save either.
    world = next ?? { ...old, store: new ResourceStore({ subscriptionId: old.store.subscriptionId }), stateDirectory: null };
    warnings.push(...await discardWorld(old));
    next ??= world = await buildWorld(saved, pairs, warnings);
    restartLog();
    outboundPolicy.resetCounts();
    for (const [name, entry] of retained) {
      const handler = next.servers[name].listeners('request')[0];
      entry.server.on('request', handler);
      next.servers[name] = entry.server;
    }
    grader?.watch(next.store);
    await openListeners(next);
    await openTls(next);
    for (const entry of retained.values()) entry.owner = next;
  } catch (error) { return abandon('The state could not be replaced', error); }
  next.startSaving();
  return { warnings };
}

if (process.env.GLOBALSTACK_COSMOS_POSTGRES_URL) {
  const { Pool } = await loadPostgres();
  cosmosPool = new Pool({ connectionString: process.env.GLOBALSTACK_COSMOS_POSTGRES_URL, max: 8 });
  cosmosItems = createCosmosItemStore({ pool: cosmosPool });
  await cosmosItems.initialize();
}
let iotHubCertificateDirectory = null;
if (process.env[endpointDefinition('iotHubMqtt').env] !== 'off') {
  try {
    iotHubTls = process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE && process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE
      ? { cert: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE), key: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE) }
      : await generateLocalCertificate({ directory: iotHubCertificateDirectory = await mkdtemp(join(tmpdir(), 'globalstack-iothub-')) });
    if (iotHubTls.certFile) console.log(`[globalstack] IoT Hub MQTT certificate: ${iotHubTls.certFile}`);
  } catch (error) {
    console.error(`[globalstack] IoT Hub MQTT endpoint not started: ${error.message}`);
    if (iotHubCertificateDirectory) { await rm(iotHubCertificateDirectory, { recursive: true, force: true }).catch(() => {}); iotHubCertificateDirectory = null; }
    iotHubTls = null;
  }
}

// Everything a world reads from outside itself. A reset or restore builds the next world from the same context.
const worldContext = { env: process.env, grader, localRoute, entraDomain, externalIssuers, nativeFunctionsWorkers, trustFiles, workloadDirectory, stateSaveSeconds, stateGenerator,
  cosmosItems, iotHubTls, sqlTls, redisTls, tlsRequested, profile, gate, maxRecordBytes, tlsListener: () => tlsListener, tlsDescription: () => tlsDescription(), started: () => started, replacing: () => underWay };
try { world = await createWorld(worldContext, { initial: true }); }
catch (error) {
  if (!(error instanceof WorldStartError)) throw error;
  console.error(error.message);
  process.exit(1);
}
grader?.watch(world.store);
await openListeners(world, { initial: true }).catch(async error => {
  if (engineTls) await Promise.all([workloadDirectory, iotHubCertificateDirectory].filter(Boolean)
    .map(directory => rm(directory, { recursive: true, force: true }).catch(() => {})));
  throw error;
});
if (grader) await bind(null, 'grader', grader.server, configuredPort('grader'), configuredHost('grader'), { globalstackEndpoint: 'grader' });
if (world.servers.appInsights) process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT ??= `http://${process.env.GLOBALSTACK_HOST ?? '127.0.0.1'}:${world.servers.appInsights.address().port}/`;

// Optional HTTPS listener for the management API, for tools that refuse plain HTTP.
const tlsPort = process.env.GLOBALSTACK_TLS_PORT;
if (tlsPort !== undefined && tlsPort !== '' && tlsPort !== 'off') {
  try {
    if (!/^\d+$/.test(tlsPort) || Number(tlsPort) > 65535) throw new Error('GLOBALSTACK_TLS_PORT must be a port number or "off".');
    const certFile = process.env.GLOBALSTACK_TLS_CERT_FILE, keyFile = process.env.GLOBALSTACK_TLS_KEY_FILE;
    if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Set GLOBALSTACK_TLS_CERT_FILE and GLOBALSTACK_TLS_KEY_FILE together.');
    const material = certFile ? { cert: await readFile(certFile, 'utf8'), key: await readFile(keyFile, 'utf8'), certFile }
      : engineTls ?? await ensureLocalCertificate(localTlsDirectory);
    // The local certificate together with the public roots Node.js ships, for tools that also need to reach real sites.
    const bundleFile = join(dirname(resolvePath(material.certFile)), 'globalstack-proxy-roots.crt');
    await writeFile(bundleFile, proxyTrustBundle(material.cert), { mode: 0o644 });
    const proxyMode = (process.env.GLOBALSTACK_AZURE_PROXY ?? '').toLowerCase();
    tlsListener = { material, port: Number(tlsPort), certificateFile: resolvePath(material.certFile), trustFile: bundleFile,
      proxy: /^(1|on|true|strict)$/.test(proxyMode)
        ? { port: world.servers.arm.address().port, trustFile: bundleFile, ...(proxyMode === 'strict' || profile ? { passThrough: false } : {}) } : null };
    await openTls(world);
  } catch (error) {
    tlsListener = null;
    if (error.globalstackTls) throw error;
    throw new Error(`The HTTPS listener could not start: ${error.message}`);
  }
}
started = true;
/** The outbound policy in effect: { mode, defaulted, allow }. */
export const outbound = (({ mode, defaulted, allow }) => ({ mode, defaulted, allow }))(outboundPolicy.summary());
/** Port and certificate of the HTTPS management listener, or null when it is off. */
export const tls = tlsDescription();
export const sqlCertificateFile = sqlTls ? resolvePath(sqlTls.certFile) : null;

export const redisCertificateFile = redisTls ? resolvePath(redisTls.certFile) : null;

const listening = () => Object.fromEntries(listenerDefinitions.filter(({ name }) => world.servers[name]?.listening)
  .map(({ name, scheme = 'http' }) => [name, { port: world.servers[name].address().port, scheme }]));
/** Listening endpoints by name, each with its bound port and URL scheme. The grader is listed here but not in the health response agents can read. */
export const endpoints = { ...listening(), ...(grader ? { grader: { port: grader.server.address().port, scheme: 'http' } } : {}) };

const stop = async () => {
  try {
    await replacing?.catch(() => {});
    world.stateDirectory?.stop();
    await world.stateDirectory?.save().catch(error => console.error(`Could not save ${world.stateDirectory.file}: ${error.message}`));
    await Promise.all([closeListeners(world), ...(grader ? [new Promise(resolve => { grader.server.close(resolve); grader.server.closeAllConnections?.(); })] : [])]);
    try { await cosmosPool?.end(); }
    finally { await world.dispose(); }
  } finally {
    // The temporary directories go whatever happened above; a failure there still ends in the crash record.
    if (workloadDirectory) await rm(workloadDirectory, { recursive: true, force: true }).catch(() => {});
    if (iotHubCertificateDirectory) await rm(iotHubCertificateDirectory, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(0);
};
// A second signal while the first stop is still running joins it; it does not start another or cut the first short.
const shutdown = () => { stopping ??= stop(); };

installCrashRecord({ activity: () => { if (!grader) return null; const { chainId, head, count } = grader.log.summary(); return { chainId, head, count }; } });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Sent only once the stop handlers are in place: a parent that stops the emulator the moment it is ready still gets a clean stop.
// Process-level tests use the ports to find the endpoints without reserving fixed ones.
process.send?.({ type: 'ready', ports: Object.fromEntries(Object.entries(endpoints).map(([name, { port }]) => [name, port])), tls, ...(sqlCertificateFile ? { sqlCertificateFile } : {}), ...(redisCertificateFile ? { redisCertificateFile } : {}) });
