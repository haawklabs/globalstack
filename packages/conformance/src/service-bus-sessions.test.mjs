import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { serviceBusRoles } from '../../azure-data-plane/src/service-bus-token-auth.mjs';
import { createServiceBusAmqpGateway } from '../../azure-data-plane/src/service-bus-amqp-gateway.mjs';
import { createServiceBusSessionStore } from '../../azure-data-plane/src/service-bus-sessions.mjs';

const exec = promisify(execFile);
const subscription = '00000000-0000-0000-0000-000000000000';
const principal = '11111111-1111-4111-8111-111111111111';
const namespaceId = `/subscriptions/${subscription}/resourceGroups/agents/providers/Microsoft.ServiceBus/namespaces/support-bus`;
const queueId = `${namespaceId}/queues/tickets`, hostname = 'support-bus.servicebus.windows.net';

test('session store locks one owner per session, keeps order and dead-letters after the max delivery count', () => {
  let clock = 1000;
  const store = createServiceBusSessionStore({ now: () => clock });
  const queue = { properties: { lockDuration: 'PT30S', maxDeliveryCount: 2 } };
  store.send('q', queue, [{ sessionId: 's', message: { message_id: 1 } }, { sessionId: 's', message: { message_id: 2 } }]);
  const owner = {}, other = {};
  assert.deepEqual(store.accept('q', queue, null, owner), { sessionId: 's', lockedUntil: 31000 });
  assert.throws(() => store.accept('q', queue, 's', other), { condition: 'com.microsoft:session-cannot-be-locked' });
  assert.equal(store.accept('q', queue, null, other), null);
  const first = store.next('q', 's', owner);
  assert.equal(first.message.message_id, 1);
  clock = 32000;
  assert.throws(() => store.next('q', 's', owner), { condition: 'com.microsoft:session-lock-lost' });
  store.accept('q', queue, 's', other);
  const again = store.next('q', 's', other);
  assert.equal(again.message.message_id, 1, 'An expired session lock returns in-flight messages to the head');
  assert.equal(again.deliveryCount, 2);
  store.settle('q', 's', other, again.lockToken, 'abandon');
  assert.deepEqual(store.counts('q'), { active: 1, deadLetter: 1 });
  assert.equal(store.receiveDeadLetter('q').deadLetterReason, 'MaxDeliveryCountExceeded');
  store.setState('q', 's', other, Buffer.from('x'));
  assert.equal(store.getState('q', 's', other).toString(), 'x');
  assert.equal(store.renew('q', 's', other), 62000);
});

test('Azure SDK session receivers get ordered, exclusive, settled and dead-lettered session messages through the gateway', { timeout: 85000 }, async t => {
  const resources = new ResourceStore(), { publicKey, privateKey } = await generateKeyPair('RS256');
  const issuer = 'https://identity.globalstack.test/';
  const trust = { issuer, tenantId: subscription, subscriptionIds: [subscription],
    jwks: { keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' }] } };
  resources.resources.set(namespaceId.toLowerCase(), { id: namespaceId, type: 'Microsoft.ServiceBus/namespaces', properties: { disableLocalAuth: true } });
  resources.resources.set(queueId.toLowerCase(), { id: queueId, name: 'tickets', type: 'Microsoft.ServiceBus/namespaces/queues',
    properties: { requiresSession: true, lockDuration: 'PT1M', maxDeliveryCount: 3, deadLetteringOnMessageExpiration: true } });
  for (const [index, role] of [serviceBusRoles.sender, serviceBusRoles.receiver].entries()) {
    const id = `${queueId}/providers/Microsoft.Authorization/roleAssignments/2222222${index}-2222-4222-8222-222222222222`.toLowerCase();
    resources.resources.set(id, { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: queueId, principalId: principal,
      roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${role}` } });
  }
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ tid: subscription, oid: principal }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(issuer).setAudience('https://servicebus.azure.net/').setIssuedAt(now - 10).setNotBefore(now - 10).setExpirationTime(now + 600).sign(privateKey);
  const directory = await mkdtemp(join(tmpdir(), 'gs-bus-session-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cert = join(directory, 'ca.pem'), key = join(directory, 'key.pem');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname},IP:127.0.0.1`]);
  const sessions = createServiceBusSessionStore();
  const gateway = await createServiceBusAmqpGateway({ store: resources, trusts: [trust], namespaceId, sessions,
    tls: { cert: await readFile(cert), key: await readFile(key) }, send: async () => { throw new Error('session queues bypass the backend'); } });
  t.after(() => gateway.dispose());
  if (process.env.GLOBALSTACK_SERVICE_BUS_PYTHON) {
    await exec(process.env.GLOBALSTACK_SERVICE_BUS_PYTHON,
      [fileURLToPath(new URL('../../../scripts/e2e/service-bus-python.py', import.meta.url))], {
        env: { PATH: process.env.PATH, PROBE_CA: cert, PROBE_TOKEN: token, PROBE_HOST: hostname, PROBE_PORT: String(gateway.port) },
        timeout: 25000, maxBuffer: 100000 });
    assert.deepEqual(sessions.counts('tickets'), { active: 1, deadLetter: 0 });
    t.diagnostic('Python client settled the session message');
  }
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('./service-bus-sessions-client.mjs', import.meta.url))], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, PROBE_TOKEN: token, PROBE_HOST: hostname, PROBE_ENDPOINT: `sb://127.0.0.1:${gateway.port}` },
    timeout: 50000, maxBuffer: 100000 });
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.error, undefined, result.error);
  if (process.env.GLOBALSTACK_SERVICE_BUS_PYTHON) assert.deepEqual(result.handoff, ['py2', 'handoff']);
  assert.equal(result.sendWithoutSession, 'InvalidOperationError');
  assert.equal(result.plainReceiver, 'InvalidOperationError');
  assert.equal(result.acceptedSession, 'customer-a');
  assert.equal(result.lockedUntilFuture, true);
  assert.equal(result.secondLock, 'SessionCannotBeLocked');
  assert.deepEqual(result.firstBatch, ['customer-a:a1', 'customer-a:a2']);
  assert.deepEqual(result.afterAbandon, ['a2:1', 'a3:0'], 'An abandoned message returns to the head of its session');
  assert.equal(result.state, JSON.stringify({ step: 'approved' }));
  assert.equal(result.renewed, true);
  assert.equal(result.nextSession, 'customer-b');
  assert.equal(result.poison, 'b1');
  assert.deepEqual(result.remaining, ['b2']);
  assert.ok(['ServiceTimeout', 'SessionCannotBeLocked'].includes(result.noSession), result.noSession);
  assert.deepEqual(result.deadLetter, ['b1:PoisonTicket', 'b2:MaxDeliveryCountExceeded']);
  assert.deepEqual(sessions.counts('tickets'), { active: 0, deadLetter: 0 });
});
