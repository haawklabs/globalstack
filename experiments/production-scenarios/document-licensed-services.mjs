import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { runDocumentCheck } from './run-failure.mjs';
import { createLocalCertificate, sqlCertificateNames } from '../../packages/core/src/local-certificate.mjs';
import { AzureSqlEngines, createAzureSqlGateway } from '../../packages/azure-data-plane/src/azure-sql-gateway.mjs';
import { createMessagingEngine, messagingNamespaceOf } from '../../packages/azure-data-plane/src/messaging-emulators.mjs';
import { microsoftEulas, requireMicrosoftEula } from '../../packages/azure-data-plane/src/microsoft-eula.mjs';
import { hubRoundTrip, queueRoundTrip, waitForNamespace } from '../../packages/conformance/src/support/messaging-round-trip.mjs';

const messagingChecks = {
  serviceBus: { id: 'service-bus', label: 'Service Bus' },
  eventHubs: { id: 'event-hubs', label: 'Event Hubs' },
};

const require = createRequire(new URL('./support-agent-app/package.json', import.meta.url));

const licensedGroup = ({ subscription, runId }) => `/subscriptions/${subscription}/resourceGroups/gs-licensed-${runId}`;
const licensedNamespaces = runId => [
  `Microsoft.ServiceBus/namespaces/gs-licensed-${runId}-bus`,
  `Microsoft.EventHub/namespaces/gs-licensed-${runId}-events`,
];

export function scopeDocumentMessaging(engine, manifest) {
  const allowed = new Set(licensedNamespaces(manifest.runId).map(name => `${licensedGroup(manifest)}/providers/${name}`.toLowerCase()));
  const owns = ({ resource, providerRoute: route }) => {
    const id = resource?.id ?? (route && `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}`);
    return allowed.has(messagingNamespaceOf(id)?.namespaceId.toLowerCase());
  };
  let disposal;
  return {
    sync: input => owns(input) ? engine.sync(input) : null,
    unsync: input => owns(input) ? engine.unsync(input) : null,
    dispose: () => disposal ??= engine.dispose(),
  };
}

async function querySql({ ConnectionPool, store, engines, trust, name, database, password, statement, signal }) {
  signal?.throwIfAborted();
  const tls = createLocalCertificate({ names: sqlCertificateNames });
  const gateway = createAzureSqlGateway({ store, engines, tls, trust });
  await new Promise((done, fail) => { gateway.once('error', fail); gateway.listen(0, '127.0.0.1', done); });
  try {
    signal?.throwIfAborted();
    const port = gateway.address().port;
    const pool = new ConnectionPool({ server: `${name}.sql.localhost`, port, database, user: 'sqladmin', password,
      connectionTimeout: 160000, requestTimeout: 10000, pool: { max: 1 },
      options: { encrypt: true, trustServerCertificate: false, cryptoCredentialsDetails: { ca: tls.cert },
        connector: async () => connect({ port, host: '127.0.0.1', signal }) } });
    try {
      await pool.connect();
      signal?.throwIfAborted();
      return (await pool.request().batch(statement)).recordset;
    } finally { await pool.close(); }
  } finally {
    gateway.closeAllConnections();
    await new Promise(done => gateway.close(done));
  }
}

export function createDocumentLicensedServices({ store, directory, manifest, trust }) {
  requireMicrosoftEula(Object.values(microsoftEulas));
  const { ConnectionPool } = require('mssql');
  const messaging = createMessagingEngine({ store, directory, log: () => {}, report: () => {} });
  const azureSqlEngines = new AzureSqlEngines({ directory });
  const scopedMessaging = scopeDocumentMessaging(messaging, manifest);
  const exchange = async ({ kind, namespaceId, message, signal }) => {
    const { id, label } = messagingChecks[kind];
    const namespace = await runDocumentCheck(`${id}-engine`, `The ${label} engine did not become ready.`, async verify => {
      await messaging.settled(namespaceId);
      const name = namespaceId.split('/').at(-1);
      const current = messaging.describe()?.namespaces.find(item => item.name === name && item.kind === kind);
      verify(current?.state === 'ready');
      verify(current.amqpPort > 0, `The ${label} engine did not open an AMQP port.`);
      return current;
    }, signal);
    signal?.throwIfAborted();
    const roundTrip = kind === 'serviceBus' ? queueRoundTrip : hubRoundTrip;
    return roundTrip({ host: '127.0.0.1', port: namespace.amqpPort, hostname: '127.0.0.1', signal }, namespace.connectionString, 'work', message);
  };
  return { messaging: scopedMessaging, azureSqlEngines, async probe(options) {
    const interrupt = options.signal && addAbortListener(options.signal, () => {
      // Runtime disposal awaits these same operations and reports any failures.
      void Promise.allSettled([scopedMessaging.dispose(), azureSqlEngines.dispose()]);
    });
    try {
      return await probeDocumentLicensedServices({ ...options, exchange,
        query: args => querySql({ ConnectionPool, store, engines: azureSqlEngines, trust, ...args }) });
    } finally { interrupt?.[Symbol.dispose](); }
  } };
}

export async function probeDocumentLicensedServices({ request, exchange, query, signal, ...options }) {
  signal?.throwIfAborted();
  let interrupt;
  const cancelled = signal && new Promise((_, reject) => {
    interrupt = addAbortListener(signal, () => reject(signal.reason));
  });
  const untilStopped = action => {
    signal?.throwIfAborted();
    const pending = action();
    return signal ? Promise.race([pending, cancelled]) : pending;
  };
  try {
    return await runLicensedChecks({ ...options,
      request: (method, path, body, limits) => untilStopped(() => request(method, path, body, { ...limits, signal })),
      exchange: args => untilStopped(() => exchange({ ...args, signal })),
      query: args => untilStopped(() => query({ ...args, signal })),
      signal,
    });
  } finally { interrupt?.[Symbol.dispose](); }
}

async function runLicensedChecks({ request, subscription, runId, location, exchange, query, signal }) {
  // The document group's cleanup has its own inventory. This group lives only in the sample's in-memory store.
  const name = `gs-licensed-${runId}`;
  const group = licensedGroup({ subscription, runId });
  const options = { timeoutMs: 30000, maxResponseBytes: 65536 };
  const id = resource => `${group}/providers/${resource}`;
  const path = (resource, version) => `${id(resource)}?api-version=${version}`;
  const put = (check, label, url, body, expected) => {
    const message = `Could not provision ${label}`;
    return runDocumentCheck(check, `${message}.`, async verify => {
      const { status } = await request('PUT', url, body, options);
      const detail = Number.isInteger(status) && status >= 100 && status <= 599 ? ` (HTTP ${status})` : '';
      verify(expected.includes(status), `${message}${detail}.`);
    }, signal);
  };
  await put('resource-group', 'the resource group', `${group}?api-version=2021-04-01`, { location }, [200, 201]);
  const putResource = (check, label, resource, version, body) => put(check, label, path(resource, version), body, [200, 201, 202]);
  const message = `sample-${runId}`;
  const [bus, hubs] = licensedNamespaces(runId);
  const checks = [
    { kind: 'serviceBus', resource: bus, version: '2022-10-01-preview',
      child: 'queues/work', properties: {} },
    { kind: 'eventHubs', resource: hubs, version: '2024-01-01',
      child: 'eventhubs/work', properties: { partitionCount: 2 } },
  ];
  const evidence = {};
  for (const { kind, resource, version, child, properties } of checks) {
    const { id: check, label } = messagingChecks[kind];
    await putResource(`${check}-namespace`, `the ${label} namespace`, resource, version, { location, sku: { name: 'Standard' } });
    await runDocumentCheck(`${check}-namespace-ready`, `The ${label} namespace did not finish provisioning.`,
      () => waitForNamespace((method, url) => request(method, url, undefined, options), path(resource, version), signal), signal);
    await putResource(`${check}-entity`, `the ${label} entity`, `${resource}/${child}`, version, { properties });
    await runDocumentCheck(`${check}-round-trip`, `${label} round trip failed.`, async verify => {
      verify(await exchange({ kind, namespaceId: id(resource), child, message }) === message);
    }, signal);
    evidence[kind] = true;
  }
  const version = '2023-08-01', server = `Microsoft.Sql/servers/${name}`, database = 'probe';
  const password = `Gs!${randomBytes(20).toString('hex')}`;
  await putResource('sql-server', 'the SQL server', server, version, { location, properties: { administratorLogin: 'sqladmin', administratorLoginPassword: password, publicNetworkAccess: 'Enabled' } });
  await putResource('sql-database', 'the SQL database', `${server}/databases/${database}`, version, { location });
  await putResource('sql-firewall', 'the SQL firewall rule', `${server}/firewallRules/local`, version, { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  await runDocumentCheck('sql-query', 'The SQL query failed.', async verify => {
    const rows = await query({ name, database, password, statement: 'SELECT 42 AS value' });
    verify(isDeepStrictEqual(rows, [{ value: 42 }]), 'The SQL query did not return the expected row.');
  }, signal);
  return { ...evidence, azureSql: true };
}
