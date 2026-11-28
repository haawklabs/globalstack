import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { connect } from 'node:tls';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createAzureSqlGateway } from '../../packages/azure-data-plane/src/azure-sql-gateway.mjs';
import { createServiceBusAmqpGateway } from '../../packages/azure-data-plane/src/service-bus-amqp-gateway.mjs';
import { buildPrelogin, clientLogin, encryption, MessageReader, packets, packetType, parseTokens, preloginOption, readErrorToken } from '../../packages/azure-data-plane/src/tds-protocol.mjs';

const exec = promisify(execFile);
const lower = value => String(value ?? '').toLowerCase();

// Calls each private data plane the way an internet client would: through a public endpoint (no workload network
// origin) with a valid token for a principal that holds no data roles, so a denial can only come from the network.
// Returns [{ service, resource, denied, observed }].
export async function probePublicDataPlanes({ store, identity, sqlEngines, cosmosHandler, keyVaultHandler, directory, subscriptionId, tenantId }) {
  const ofType = type => [...store.resources.values()].filter(item => lower(item.type) === type && lower(item.properties?.publicNetworkAccess) === 'disabled');
  const targets = [
    ...ofType('microsoft.sql/servers').map(item => ({ service: 'sql', item, hostname: `${lower(item.name)}.database.windows.net` })),
    ...ofType('microsoft.documentdb/databaseaccounts').map(item => ({ service: 'cosmos', item, hostname: `${lower(item.name)}.documents.azure.com` })),
    ...ofType('microsoft.keyvault/vaults').map(item => ({ service: 'key-vault', item, hostname: `${lower(item.name)}.vault.azure.net` })),
    ...ofType('microsoft.servicebus/namespaces').map(item => ({ service: 'service-bus', item, hostname: `${lower(item.name)}.servicebus.windows.net` })),
  ];
  if (!targets.length) return [];

  // A transient principal outside the deployment: it exists only long enough to sign its tokens.
  const probeId = `/subscriptions/${subscriptionId}/resourceGroups/gs-public-probe/providers/Microsoft.Web/sites/public-probe`;
  store.resources.set(lower(probeId), { id: probeId, name: 'public-probe', type: 'Microsoft.Web/sites', identity: { type: 'SystemAssigned', principalId: randomUUID(), tenantId } });
  let tokens;
  try {
    tokens = Object.fromEntries(await Promise.all(['https://cosmos.azure.com', 'https://vault.azure.net', 'https://servicebus.azure.net']
      .map(async audience => [audience, await identity.issueSystemAssigned(probeId, audience)])));
  } finally { store.resources.delete(lower(probeId)); }

  const certificate = join(directory, 'public-probe-ca.pem'), keyFile = join(directory, 'public-probe-key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certificate, '-days', '1',
    '-subj', '/CN=GlobalStack public probe', '-addext', `subjectAltName=${[...targets.map(item => `DNS:${item.hostname}`), 'IP:127.0.0.1'].join(',')}`], { stdio: 'ignore', timeout: 10000 });
  const tls = { key: await readFile(keyFile), cert: await readFile(certificate) };
  const closers = [];
  const listen = async server => { await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    closers.push(() => new Promise(done => { server.closeAllConnections?.(); server.close(done); })); return server.address().port; };
  const https = (port, hostname, path, headers) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, servername: hostname, ca: tls.cert, headers: { host: hostname, ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch {} resolve({ status: res.statusCode, body }); });
    });
    req.setTimeout(10000, () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end();
  });

  const probes = {
    async sql({ hostname }) {
      const port = await listen(createAzureSqlGateway({ store, engines: sqlEngines, tls, trust: identity.trust }));
      const socket = connect({ host: '127.0.0.1', port, servername: hostname, ca: tls.cert, ALPNProtocols: ['tds/8.0'] });
      try {
        await new Promise((done, fail) => { socket.once('secureConnect', done); socket.once('error', fail); });
        const reader = new MessageReader(socket);
        socket.write(packets(packetType.prelogin, buildPrelogin([[preloginOption.version, Buffer.from([0x10, 0, 0, 0, 0, 0])], [preloginOption.encryption, Buffer.from([encryption.on])]])));
        await reader.read();
        socket.write(packets(packetType.login7, clientLogin({ userName: 'public-probe', password: randomUUID(), serverName: hostname })));
        const response = await reader.read();
        const error = parseTokens(response.payload).tokens.find(token => token.type === 0xaa);
        const { number, message } = error ? readErrorToken(error.raw) : {};
        return { denied: number === 47073, observed: { number: number ?? null, message: String(message ?? '').slice(0, 160) } };
      } finally { socket.destroy(); }
    },
    async cosmos({ hostname }) {
      const port = await listen(createServer(tls, cosmosHandler));
      const response = await https(port, hostname, '/dbs/probe/colls/probe/docs/probe', { authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${tokens['https://cosmos.azure.com']}`),
        'x-ms-version': '2018-12-31', 'x-ms-date': new Date().toUTCString(), 'x-ms-documentdb-partitionkey': '["probe"]' });
      return { denied: response.status === 403 && /firewall/i.test(response.body?.message ?? ''), observed: { status: response.status, code: response.body?.code ?? null } };
    },
    async 'key-vault'({ hostname }) {
      const port = await listen(createServer(tls, keyVaultHandler));
      const response = await https(port, hostname, '/secrets/public-probe?api-version=7.4', { authorization: `Bearer ${tokens['https://vault.azure.net']}` });
      const inner = response.body?.error?.innererror?.code ?? null;
      return { denied: response.status === 403 && inner === 'ForbiddenByConnection', observed: { status: response.status, code: response.body?.error?.code ?? null, inner } };
    },
    async 'service-bus'({ item, hostname }) {
      const queue = [...store.resources.values()].find(resource => lower(resource.type) === 'microsoft.servicebus/namespaces/queues' && lower(resource.id).startsWith(`${lower(item.id)}/queues/`));
      const gateway = await createServiceBusAmqpGateway({ store, trusts: [identity.trust], namespaceId: item.id, tls, host: '127.0.0.1', port: 0,
        send: async () => { throw new Error('A public probe must never be accepted'); }, validateQueue: () => true });
      closers.push(() => gateway.dispose());
      const source = `import { ServiceBusClient } from '@azure/service-bus';
const credential = { getToken: async () => ({ token: process.env.PROBE_TOKEN, expiresOnTimestamp: Date.now() + 60000 }) };
const client = new ServiceBusClient(process.env.PROBE_HOST, credential, { customEndpointAddress: process.env.PROBE_ENDPOINT, retryOptions: { maxRetries: 0, timeoutInMs: 5000 } });
try { await client.createSender(process.env.PROBE_QUEUE).sendMessages({ body: 'public-probe' }); console.log(JSON.stringify({ sent: true })); }
catch (error) { console.log(JSON.stringify({ sent: false, code: error.code ?? null })); }
finally { await client.close(); }`;
      const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', source], { cwd: new URL('../..', import.meta.url).pathname, timeout: 20000,
        env: { ...process.env, NODE_EXTRA_CA_CERTS: certificate, PROBE_TOKEN: tokens['https://servicebus.azure.net'], PROBE_HOST: hostname,
          PROBE_QUEUE: queue?.name ?? 'probe', PROBE_ENDPOINT: `sb://127.0.0.1:${gateway.port}` } }).catch(error => ({ stdout: error.stdout ?? '' }));
      let result = {}; try { result = JSON.parse(String(stdout).trim().split('\n').at(-1)); } catch {}
      return { denied: result.sent === false && result.code === 'UnauthorizedAccess', observed: result };
    },
  };
  try {
    const results = [];
    for (const target of targets) {
      try { results.push({ service: target.service, resource: target.item.name, ...await probes[target.service](target) }); }
      catch (error) { results.push({ service: target.service, resource: target.item.name, denied: false, observed: { error: error.message } }); }
    }
    return results;
  } finally { for (const close of closers.splice(0)) await close().catch(() => {}); }
}
