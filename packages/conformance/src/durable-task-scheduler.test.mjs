import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createDurableTaskSchedulerGateway, resolveNativeDurableTaskSchedulerEndpoints, rewriteDurableTaskSchedulerConnectionString,
  durableTaskDataContributorRole, deployedTaskHubs } from '../../azure-data-plane/src/durable-task-scheduler.mjs';

const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/agents`;
const schedulerId = `${group}/providers/Microsoft.DurableTask/schedulers/tickets`;
const principal = '22222222-2222-4222-8222-222222222222';
const clientId = '44444444-4444-4444-8444-444444444444';

async function deploy() {
  const store = new ResourceStore();
  const arm = createArmServer({ store });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  const put = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${arm.address().port}${path}`, { method: 'PUT',
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  await put(`${group}?api-version=2022-09-01`, { location: 'westus2' });
  const scheduler = await put(`${schedulerId}?api-version=2025-11-01`, { location: 'westus2',
    properties: { sku: { name: 'Consumption' }, ipAllowlist: ['0.0.0.0/0'] } });
  const hub = await put(`${schedulerId}/taskHubs/support?api-version=2025-11-01`, { properties: {} });
  arm.closeAllConnections(); await new Promise(done => arm.close(done));
  return { store, scheduler, hub };
}

function grant(store, scope) {
  store.resources.set(`${scope.toLowerCase()}/providers/microsoft.authorization/roleassignments/r1`, {
    id: `${scope}/providers/Microsoft.Authorization/roleAssignments/r1`, type: 'Microsoft.Authorization/roleAssignments',
    properties: { scope, principalId: principal, principalType: 'ServicePrincipal',
      roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${durableTaskDataContributorRole}` } });
}

test('Durable Task Scheduler ARM resources return the scheduler endpoint and task hub dashboard', async () => {
  const { store, scheduler, hub } = await deploy();
  assert.equal(scheduler.status, 201);
  assert.equal(scheduler.body.properties.endpoint, 'https://tickets.westus2.durabletask.io');
  assert.equal(scheduler.body.properties.provisioningState, 'Succeeded');
  assert.equal(hub.status, 201);
  assert.match(hub.body.properties.dashboardUrl, /^https:\/\/dashboard\.durabletask\.io\/subscriptions\/.+\/schedulers\/tickets\/taskhubs\/support$/);
  assert.deepEqual(deployedTaskHubs(store, schedulerId), ['support']);
});

test('Functions connection strings resolve only managed identity connections to deployed schedulers', async () => {
  const { store } = await deploy();
  const resolve = value => resolveNativeDurableTaskSchedulerEndpoints({ settings: { DTS: value }, names: ['DTS'], store, subscriptionId: sub });
  const good = `Endpoint=https://tickets.westus2.durabletask.io;Authentication=ManagedIdentity;ClientID=${clientId}`;
  const [resolved] = resolve(good);
  assert.equal(resolved.hostname, 'tickets.westus2.durabletask.io');
  assert.equal(resolved.schedulerId.toLowerCase(), schedulerId.toLowerCase());
  assert.equal(rewriteDurableTaskSchedulerConnectionString(good, 8443),
    `Endpoint=https://tickets.westus2.durabletask.io:8443;Authentication=ManagedIdentity;ClientID=${clientId}`);
  assert.deepEqual(resolveNativeDurableTaskSchedulerEndpoints({ settings: {}, names: ['DTS'], store, subscriptionId: sub }), []);
  assert.throws(() => resolve('Endpoint=https://tickets.westus2.durabletask.io;Authentication=None'));
  assert.throws(() => resolve('Endpoint=https://other.westus2.durabletask.io;Authentication=ManagedIdentity'));
  assert.throws(() => resolve('Endpoint=http://tickets.westus2.durabletask.io;Authentication=ManagedIdentity'));
  assert.throws(() => resolve('Endpoint=https://tickets.westus2.durabletask.io;Authentication=ManagedIdentity;Key=abc'));
});

test('an endpoint shared by two schedulers is refused', () => {
  const store = new ResourceStore();
  const endpoint = 'https://tickets.westus2.durabletask.io';
  const resolve = () => resolveNativeDurableTaskSchedulerEndpoints({ store, subscriptionId: sub, names: ['DTS'],
    settings: { DTS: `Endpoint=${endpoint};Authentication=ManagedIdentity` } });
  const add = id => store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.DurableTask/schedulers', properties: { endpoint } });
  add(schedulerId);
  assert.equal(resolve()[0].schedulerId, schedulerId);
  const duplicate = schedulerId.replace('/resourceGroups/agents', '/resourceGroups/other');
  add(duplicate);
  assert.throws(resolve, /endpoint matches more than one scheduler/i);
  store.resources.delete(schedulerId.toLowerCase());
  assert.equal(resolve()[0].schedulerId, duplicate);
});

test('the scheduler gRPC gateway enforces token audience, task hub and Durable Task data role before relaying', async t => {
  const { store } = await deploy();
  const directory = await mkdtemp(join(tmpdir(), 'gs-dts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
    '-days', '1', '-subj', '/CN=dts', '-addext', 'subjectAltName=DNS:tickets.westus2.durabletask.io'], { stdio: 'ignore' });
  const tls = { key: await readFile(join(directory, 'key.pem')), cert: await readFile(join(directory, 'cert.pem')) };
  const seen = [];
  const upstream = http2.createServer();
  upstream.on('stream', (stream, headers) => {
    seen.push(headers);
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
    stream.end(Buffer.from([0, 0, 0, 0, 0]));
  });
  await new Promise(done => upstream.listen(0, '127.0.0.1', done));
  const upstreamSessions = new Set();
  upstream.on('session', session => upstreamSessions.add(session));
  const issuer = 'https://identity.globalstack.test/';
  const pair = await generateKeyPair('RS256');
  const key = { ...await exportJWK(pair.publicKey), alg: 'RS256', use: 'sig', kid: 'mi' };
  const gateway = await createDurableTaskSchedulerGateway({ store, schedulerId, tls,
    trusts: [{ issuer, tenantId: sub, subscriptionIds: [sub], jwks: { keys: [key] } }], upstream: `http://127.0.0.1:${upstream.address().port}` });
  t.after(async () => {
    await gateway.dispose();
    for (const session of upstreamSessions) session.destroy();
    await new Promise(done => upstream.close(done));
  });
  const token = async audience => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: issuer, aud: audience, tid: sub, oid: principal, appid: clientId, idtyp: 'app', iat: now, nbf: now, exp: now + 600 })
      .setProtectedHeader({ alg: 'RS256', kid: 'mi' }).sign(pair.privateKey);
  };
  async function call(headers) {
    const session = http2.connect(`https://127.0.0.1:${gateway.port}`, { ca: tls.cert, servername: 'tickets.westus2.durabletask.io' });
    try {
      return await new Promise((done, fail) => {
        const stream = session.request({ ':method': 'POST', ':path': '/TaskHubSidecarService/Hello', 'content-type': 'application/grpc', te: 'trailers', ...headers });
        let status;
        stream.on('response', response => { status = response['grpc-status']; });
        stream.on('trailers', trailers => { status = trailers['grpc-status']; });
        stream.on('error', fail); stream.resume(); stream.on('close', () => done(status));
        stream.on('end', () => done(status));
        stream.end(Buffer.from([0, 0, 0, 0, 0]));
      });
    } finally { session.close(); }
  }
  assert.equal(await call({ taskhub: 'support' }), '16');
  assert.equal(await call({ taskhub: 'support', authorization: `Bearer ${await token('https://storage.azure.com')}` }), '16');
  const valid = `Bearer ${await token('https://durabletask.io')}`;
  assert.equal(await call({ taskhub: 'support', authorization: valid }), '7');
  grant(store, `${schedulerId}/taskHubs/support`);
  assert.equal(await call({ taskhub: 'missing', authorization: valid }), '5');
  assert.equal(await call({ taskhub: 'support', authorization: valid, ':path': '/TaskHubSidecarService/Unknown' }), '7');
  assert.equal(seen.length, 0);
  assert.equal(await call({ taskhub: 'support', authorization: valid }), '0');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].taskhub, 'support');
  assert.equal(seen[0].authorization, undefined);
});
