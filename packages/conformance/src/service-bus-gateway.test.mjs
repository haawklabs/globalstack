import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server } from 'node:net';
import { duplexPair } from 'node:stream';
import test, { describe } from 'node:test';
import rhea from 'rhea';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createServiceBusTokenAuthorizer, serviceBusRoles } from '../../azure-data-plane/src/service-bus-token-auth.mjs';
import { createIsolatedServiceBusBackend } from './support/isolated-service-bus-backend.mjs';
import { createServiceBusAmqpGateway } from '../../azure-data-plane/src/service-bus-amqp-gateway.mjs';
import { createGrader, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createLocalCertificate } from '../../core/src/local-certificate.mjs';

const exec = promisify(execFile);
const subscription = '00000000-0000-0000-0000-000000000000';
const principal = '11111111-1111-4111-8111-111111111111';
const namespaceId = `/subscriptions/${subscription}/resourceGroups/bus-gateway/providers/Microsoft.ServiceBus/namespaces/pilot-bus`;
const queueId = `${namespaceId}/queues/document-failures`, hostname = 'pilot-bus.servicebus.windows.net';
async function fixture() {
  const store = new ResourceStore(), { publicKey, privateKey } = await generateKeyPair('RS256');
  const issuer = 'https://identity.globalstack.test/';
  const trust = { issuer, tenantId: subscription, subscriptionIds: [subscription],
    jwks: { keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' }] } };
  const namespace = { id: namespaceId, type: 'Microsoft.ServiceBus/namespaces', properties: { disableLocalAuth: true } };
  const queue = { id: queueId, name: 'document-failures', type: 'Microsoft.ServiceBus/namespaces/queues', properties: { defaultMessageTimeToLive: 'PT1H', lockDuration: 'PT1M', maxDeliveryCount: 3, deadLetteringOnMessageExpiration: true } };
  store.resources.set(namespaceId.toLowerCase(), namespace); store.resources.set(queueId.toLowerCase(), queue);
  const roleId = `${queueId}/providers/Microsoft.Authorization/roleAssignments/22222222-2222-4222-8222-222222222222`.toLowerCase();
  store.resources.set(roleId, { id: roleId, type: 'Microsoft.Authorization/roleAssignments',
    properties: { scope: queueId, principalId: principal,
      roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${serviceBusRoles.sender}` } });
  async function token(extra = {}, expiry = 300) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ tid: subscription, oid: principal, ...extra }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(issuer).setAudience('https://servicebus.azure.net/').setIssuedAt(now - 10).setNotBefore(now - 10).setExpirationTime(now + expiry).sign(privateKey);
  }
  return { store, trust, namespace, queue, roleId, token };
}

test('Service Bus authorization rechecks expiry, queue identity and current roles before every send', async () => {
  const f = await fixture(), authorize = createServiceBusTokenAuthorizer({ store: f.store, trusts: [f.trust] });
  const input = { namespaceId, queueName: 'document-failures', operation: 'send', authorization: `Bearer ${await f.token()}` };
  const generation = await authorize(input); assert.equal(generation.principal, principal);
  for (const authorization of ['', 'SharedAccessSignature synthetic', 'Bearer invalid', `Bearer ${await f.token({}, -1)}`, `Bearer ${await f.token({ scp: 'delegated' })}`]) {
    assert.equal(await authorize({ ...input, authorization }), null);
  }
  assert.equal(await authorize({ ...input, queueName: 'other' }), null);
  assert.equal(await authorize({ ...input, operation: 'receive' }), null);
  const role = f.store.resources.get(f.roleId); f.store.resources.delete(f.roleId);
  assert.equal(await authorize({ ...input, generation }), null);
  f.store.resources.set(f.roleId, role);
  f.store.resources.set(queueId.toLowerCase(), structuredClone(f.queue));
  assert.equal(await authorize({ ...input, generation }), null);
  assert.ok(await authorize(input));
  f.store.resources.delete(namespaceId.toLowerCase());
  assert.equal(await authorize(input), null);
  f.store.resources.set(namespaceId.toLowerCase(), f.namespace);
  const pending = authorize(input);
  f.store.resources.delete(queueId.toLowerCase());
  assert.equal(await pending, null, 'Deletion during signature verification must deny the operation');
});

test('Azure Service Bus Data Owner authorizes send and receive, and no other operation', async () => {
  const f = await fixture(), authorize = createServiceBusTokenAuthorizer({ store: f.store, trusts: [f.trust] });
  f.store.resources.get(f.roleId).properties.roleDefinitionId = `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${serviceBusRoles.owner}`;
  const input = { namespaceId, queueName: 'document-failures', authorization: `Bearer ${await f.token()}` };
  assert.equal((await authorize({ ...input, operation: 'send' })).principal, principal);
  assert.equal((await authorize({ ...input, operation: 'receive' })).principal, principal);
  assert.equal(await authorize({ ...input, operation: 'manage' }), null);
  f.store.resources.delete(f.roleId);
  assert.equal(await authorize({ ...input, operation: 'send' }), null);
});

test('a namespace with public network access disabled authorizes only workloads with a Private Link path', async () => {
  const f = await fixture(), group = namespaceId.split('/providers/')[0];
  const put = (id, type, properties = {}) => f.store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });
  const vnet = `${group}/providers/Microsoft.Network/virtualNetworks/net`, site = `${group}/providers/Microsoft.Web/sites/worker`;
  const endpoint = `${group}/providers/Microsoft.Network/privateEndpoints/pe-bus`, zone = `${group}/providers/Microsoft.Network/privateDnsZones/privatelink.servicebus.windows.net`;
  put(vnet, 'Microsoft.Network/virtualNetworks'); put(site, 'Microsoft.Web/sites', { virtualNetworkSubnetId: `${vnet}/subnets/functions` });
  put(endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: 'bus', properties: { privateLinkServiceId: namespaceId, groupIds: ['namespace'] } }] });
  put(zone, 'Microsoft.Network/privateDnsZones');
  put(`${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(`${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: 'bus', properties: { privateDnsZoneId: zone } }] });
  f.namespace.properties.publicNetworkAccess = 'Disabled';
  const input = { namespaceId, queueName: 'document-failures', operation: 'send', authorization: `Bearer ${await f.token()}` };
  assert.equal(await createServiceBusTokenAuthorizer({ store: f.store, trusts: [f.trust] })(input), null, 'a public endpoint is denied');
  assert.ok(await createServiceBusTokenAuthorizer({ store: f.store, trusts: [f.trust], caller: site })(input));
  f.store.resources.delete(endpoint.toLowerCase());
  assert.equal(await createServiceBusTokenAuthorizer({ store: f.store, trusts: [f.trust], caller: site })(input), null, 'removing the private endpoint cuts the path');
});

test('the sealed chain records admitted and refused Service Bus queue connections', { timeout: 5000 }, async t => {
  const f = await fixture();
  const grader = createGrader({ settings: { token: 'test-only', snapshotLimit: 0 }, store: () => f.store });
  const sent = [];
  let listener;
  const listen = t.mock.method(Server.prototype, 'listen', function () {
    listener = this;
    this.address = () => ({ port: 0 });
    queueMicrotask(() => this.emit('listening'));
    return this;
  });
  try {
    const gateway = await createServiceBusAmqpGateway({ store: f.store, trusts: [f.trust], namespaceId, tls: createLocalCertificate(),
      recordConnection: grader.recordConnection, send: async ({ messages }) => sent.push(...messages) });
    t.after(() => gateway.dispose());
  } finally { listen.mock.restore(); }
  const queueName = f.queue.name, credential = await f.token(), signal = AbortSignal.timeout(4000);
  const event = (emitter, name) => once(emitter, name, { signal });
  for (const [valid, canReply] of [[true, true], [false, true], [true, false]]) {
    const [client, socket] = duplexPair();
    const closed = event(socket, 'close');
    listener.emit('secureConnection', socket);
    const connection = rhea.create_container().connect({ hostname, reconnect: false, connection_details: () => ({
      connect(_port, _host, _options, ready) { queueMicrotask(ready); return client; },
    }) });
    let accepted;
    try {
      await event(connection, 'connection_open');
      const sender = connection.open_sender('$cbs');
      const receiver = connection.open_receiver({ source: '$cbs', target: 'reply', ...(canReply ? {} : { credit_window: 0 }) });
      await Promise.all([event(sender, 'sendable'), event(receiver, 'receiver_open')]);
      const reply = canReply ? event(receiver, 'message') : event(sender, 'sender_close');
      sender.send({ message_id: 'grant', reply_to: 'reply', application_properties: { operation: 'put-token', type: 'jwt', name: queueName },
        body: valid ? credential : 'invalid-test-token' });
      const [answer] = await reply;
      if (canReply) assert.equal(answer.message.application_properties['status-code'], valid ? 202 : 401);
      const queue = connection.open_sender(queueName);
      await event(queue, 'sendable');
      const outcome = Promise.race([event(queue, 'accepted').then(() => true), event(queue, 'rejected').then(() => false)]);
      queue.send({ body: rhea.message.data_section(Buffer.from('private queue message')) });
      accepted = await outcome;
      const ended = event(connection, 'connection_close');
      connection.close();
      await ended;
    } finally { socket.destroy(); client.destroy(); }
    await closed;
    assert.equal(accepted, valid && canReply);
  }
  assert.equal(sent.length, 1);
  const { page } = grader.log.seal({});
  const activity = page({});
  assert.ok(verifyActivityPage(activity));
  assert.deepEqual(activity.entries.filter(entry => entry.protocol === 'amqp').map(({ listener, resourceId, principal, accepted }) =>
    [listener, resourceId, principal, accepted]), [
    ['serviceBus', queueId, principal, true], ['serviceBus', queueId, null, false], ['serviceBus', queueId, principal, false],
  ]);
  assert.ok(!JSON.stringify(activity).includes(credential));
  assert.doesNotMatch(JSON.stringify(activity), /private queue message|invalid-test-token/);
});

// These tests mostly wait and share no state, so they run at the same time.
describe('Azure SDK probes', { concurrency: true }, () => {
  test('native Azure SDK sends only after CBS authentication and backend acknowledgement', { timeout: process.env.GLOBALSTACK_SERVICEBUS_BACKEND === 'official' ? 240000 : 120000 }, async t => {
    const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'gs-bus-tls-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cert = join(directory, 'ca.pem'), key = join(directory, 'key.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname},IP:127.0.0.1`]);
    const sent = [], events = [];
    const official = process.env.GLOBALSTACK_SERVICEBUS_BACKEND === 'official'
      ? await createIsolatedServiceBusBackend({ directory, queues: ['document-failures'], dockerWorkloads: true }) : null;

    if (official) t.after(() => official.dispose());
    let failBackend = false, neverSettle = false, evidenceWritten = false, backendInvocations = 0;
    const gateway = await createServiceBusAmqpGateway({ store: f.store, trusts: [f.trust], namespaceId,
      timeoutMs: 2000, maxBackendOperations: 2, validateQueue: queue => queue.properties.defaultMessageTimeToLive === 'PT1H', tls: { cert: await readFile(cert), key: await readFile(key) }, observe: event => events.push(event),
      send: async input => { backendInvocations++; if (neverSettle) return new Promise(() => {}); if (failBackend) throw Error('synthetic backend failure'); if (official) await official.send(input); sent.push(input); } });
    t.after(async () => {
      await gateway.dispose();
      if (official) {
        await official.dispose();
        const containers = (await exec('docker', ['ps', '-a', '--format', '{{.Names}}'])).stdout.split('\n');
        const networks = (await exec('docker', ['network', 'ls', '--format', '{{.Name}}'])).stdout.split('\n');
        assert.ok(official.names.every(name => !containers.includes(name)));
        assert.ok(!networks.includes(official.network));
        if (evidenceWritten) {
          const file = join(process.env.GLOBALSTACK_SERVICEBUS_EVIDENCE_DIR, 'send-probe.json');
          const report = JSON.parse(await readFile(file)); report.cleanupVerified = true;
          report.cleanupCompletedAt = new Date().toISOString();
          await writeFile(file, JSON.stringify(report, null, 2) + '\n');
        }
      }
    });
    async function probe(token, sas = false, queueName = 'document-failures') {
      const source = `import { ServiceBusClient } from '@azure/service-bus';
const credential = { getToken: async () => ({ token: process.env.PROBE_TOKEN, expiresOnTimestamp: Date.now()+300000 }) };
const client = process.env.PROBE_SAS === 'true'
 ? new ServiceBusClient('Endpoint=sb://${hostname}/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=c3ludGhldGlj;', {customEndpointAddress:process.env.PROBE_ENDPOINT,retryOptions:{maxRetries:0,timeoutInMs:3000}})
 : new ServiceBusClient('${hostname}', credential, {customEndpointAddress:process.env.PROBE_ENDPOINT,retryOptions:{maxRetries:0,timeoutInMs:3000}});
try { await client.createSender(process.env.PROBE_QUEUE).sendMessages({body:{event:'failure'},messageId:'message-1',correlationId:'upload-1',applicationProperties:{category:'document_processing'}},{abortSignal:AbortSignal.timeout(5000)}); console.log('accepted'); }
catch { console.log('rejected'); } finally { await client.close(); }`;
      const result = await exec(process.execPath, ['--input-type=module', '-e', source], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, PROBE_TOKEN: token, PROBE_SAS: String(sas), PROBE_QUEUE: queueName,
          PROBE_ENDPOINT: `sb://127.0.0.1:${gateway.port}` }, timeout: 9000, maxBuffer: 10000 });
      return result.stdout.trim();
    }
    assert.equal(await probe(await f.token()), 'accepted');
    assert.equal(sent.length, 1); assert.equal(sent[0].messages[0].messageId, 'message-1');
    assert.equal(sent[0].messages[0].correlationId, 'upload-1');
    assert.deepEqual(JSON.parse(sent[0].messages[0].body.toString()), { event: 'failure' });
    assert.equal(sent[0].messages[0].applicationProperties.category, 'document_processing');
    f.queue.properties.defaultMessageTimeToLive = 'P7D';
    assert.equal(await probe(await f.token()), 'rejected'); assert.equal(sent.length, 1);
    f.queue.properties.defaultMessageTimeToLive = 'PT1H';
    assert.equal(await probe('invalid'), 'rejected'); assert.equal(sent.length, 1);
    assert.equal(await probe('', true), 'rejected'); assert.equal(sent.length, 1);
    assert.equal(await probe(await f.token({}, -1)), 'rejected'); assert.equal(sent.length, 1);
    assert.equal(await probe(await f.token(), false, 'other'), 'rejected'); assert.equal(sent.length, 1);
    failBackend = true;
    assert.equal(await probe(await f.token()), 'rejected'); assert.equal(sent.length, 1);
    failBackend = false;
    neverSettle = true;
    assert.equal(await probe(await f.token()), 'rejected'); assert.equal(sent.length, 1);
    neverSettle = false;
    assert.equal(await probe(await f.token()), 'accepted'); assert.equal(sent.length, 2);
    const originalRole = f.store.resources.get(f.roleId);
    f.store.resources.delete(f.roleId);
    assert.equal(await probe(await f.token()), 'rejected'); assert.equal(sent.length, 2);
    f.store.resources.set(f.roleId, originalRole); neverSettle = true;
    assert.equal(await probe(await f.token()), 'rejected');
    const beforeExhaustion = backendInvocations;
    for (let i = 0; i < 3; i++) assert.equal(await probe(await f.token()), 'rejected');
    assert.equal(backendInvocations, beforeExhaustion, 'Timed-out operations must still occupy backend admission');
    assert.ok(events.some(event => event.operation === 'authenticate' && event.accepted === false));
    assert.ok(!JSON.stringify(events).includes('Bearer'));
    if (official) {
      const receiver = official.createReceiver('document-failures');
      try {
        const received = await receiver.receiveMessages(5, { maxWaitTimeInMs: 5000 });
        assert.equal(received.length, 2);
        const message = received[0];
        assert.deepEqual(message.body, { event: 'failure' });
        assert.equal(message.messageId, 'message-1'); assert.equal(message.correlationId, 'upload-1');
        assert.equal(message.applicationProperties.category, 'document_processing');
        for (const item of received) await receiver.completeMessage(item);
        if (process.env.GLOBALSTACK_SERVICEBUS_EVIDENCE_DIR) {
          await mkdir(process.env.GLOBALSTACK_SERVICEBUS_EVIDENCE_DIR, { recursive: true, mode: 0o700 });
          await writeFile(join(process.env.GLOBALSTACK_SERVICEBUS_EVIDENCE_DIR, 'send-probe.json'), JSON.stringify({
            scope: 'Local TLS/CBS gateway with Azure Service Bus SDK 7.10.0 and an isolated Microsoft broker. SDK transport address is overridden for this probe. Not an unchanged production worker run or an Azure paired comparison.',
            sourceRevision: (await exec('git', ['rev-parse', 'HEAD'])).stdout.trim(),
            sourceDirty: Boolean((await exec('git', ['status', '--porcelain'])).stdout.trim()),
            completed: true, cleanupVerified: false, completedAt: new Date().toISOString(), images: official.images,
            actualBrokerReceipt: { body: message.body, messageId: message.messageId, correlationId: message.correlationId, applicationProperties: message.applicationProperties },
            rejectedControls: ['invalid-token', 'client-SAS', 'expired-token', 'wrong-queue', 'backend-failure', 'backend-ignores-cancellation', 'revoked-sender-role', 'outstanding-backend-admission', 'unsupported-queue-lifetime'],
            brokerMessageCountAfterControls: received.length, events,
            productionWorkerValidated: false, receiveGatewayImplemented: false, azurePaired: false,
          }, null, 2) + '\n'); evidenceWritten = true;
        }
      } finally { await receiver.close(); }
    }
  });

  test('SDK live-link settlement distinguishes broker confirmation, failure and current role revocation', { timeout: 60000 }, async t => {
    const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'gs-bus-receive-tls-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    f.store.resources.get(f.roleId).properties.roleDefinitionId = `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${serviceBusRoles.receiver}`;
    const cert = join(directory, 'ca.pem'), key = join(directory, 'key.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname},IP:127.0.0.1`]);
    const { default: rhea } = await import('rhea');
    let backendMode, supplied, settled, closed;
    const operations = [];
    const originalRole = f.store.resources.get(f.roleId);
    const gateway = await createServiceBusAmqpGateway({ store: f.store, trusts: [f.trust], namespaceId,
      tls: { cert: await readFile(cert), key: await readFile(key) }, timeoutMs: 3000,
      send: async () => { throw Error('Sending is outside this protocol contract test'); },
      observe: event => { if (backendMode === 'revoked' && event.operation === 'receive') f.store.resources.delete(f.roleId); },
      // This controlled transport tests SDK protocol handling, not queue durability.
      receive: async () => {
        if (supplied) {
          if (backendMode === 'partial-batch') await new Promise(done => setTimeout(done, 1200));
          return null;
        }
        supplied = true;
        return { lockedUntil: Date.now() + 15000, deliveryCount: 2,
          encodedAmqp: rhea.message.encode({ body: Buffer.from('contract-document'), message_id: 'contract-message',
            application_properties: { category: 'document_processing' } }).toString('base64'),
          close: async () => { closed++; },
          settle: async (operation, metadata) => {
            settled++; operations.push({ operation, metadata });
            if (backendMode === 'unconfirmed') throw Error('Actual backend acknowledgement unavailable');
            return { commitConfirmed: true };
          } };
      } });
    t.after(() => gateway.dispose());
    const source = `import { ServiceBusClient } from '@azure/service-bus';
const credential={getToken:async()=>({token:process.env.PROBE_TOKEN,expiresOnTimestamp:Date.now()+300000})};
const client=new ServiceBusClient('${hostname}',credential,{customEndpointAddress:process.env.PROBE_ENDPOINT,retryOptions:{maxRetries:0,timeoutInMs:2000}});
const receiver=client.createReceiver('document-failures',{receiveMode:'peekLock'});
let result;
console.error('receiving');
try{const messages=await receiver.receiveMessages(1,{maxWaitTimeInMs:3000});
if(messages.length!==1)throw Error('Missing controlled transport message');
const m=messages[0];result={received:true,body:m.body.toString(),deliveryCount:m.deliveryCount,lockToken:typeof m.lockToken==='string',lockedUntil:m.lockedUntilUtc instanceof Date};
console.error('settling');
try{await receiver.deadLetterMessage(m,{deadLetterReason:'DocumentProcessingFailed',deadLetterErrorDescription:'Controlled protocol test'});result.settled=true;}catch{result.settled=false;}
}catch{result={received:false,settled:false};}finally{console.error('closing receiver');await receiver.close();console.error('receiver closed');await client.close();console.error('client closed');}
console.log(JSON.stringify(result));`;
    for (const mode of ['confirmed', 'unconfirmed', 'revoked']) {
      backendMode = mode; supplied = false; settled = 0; closed = 0; f.store.resources.set(f.roleId, originalRole);
      const result = await exec(process.execPath, ['--input-type=module', '-e', source], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, PROBE_TOKEN: await f.token(), PROBE_ENDPOINT: `sb://127.0.0.1:${gateway.port}` },
        timeout: 12000, maxBuffer: 65536 });
      assert.match(result.stderr, /^receiving$.*^settling$.*^closing receiver$.*^receiver closed$.*^client closed$/ms);
      const actual = JSON.parse(result.stdout.trim());
      assert.equal(actual.received, true, `${mode}: SDK must receive the controlled message`);
      assert.equal(actual.body, 'contract-document'); assert.equal(actual.deliveryCount, 1);
      assert.equal(actual.lockToken, true); assert.equal(actual.lockedUntil, true);
      assert.equal(actual.settled, mode === 'confirmed');
      assert.equal(settled, mode === 'revoked' ? 0 : 1);
      assert.ok(closed >= 1);
    }
    backendMode = 'partial-batch'; supplied = false;
    f.store.resources.set(f.roleId, originalRole);
    const partialSource = `import assert from 'node:assert/strict';
import { ServiceBusClient } from '@azure/service-bus';
const credential={getToken:async()=>({token:process.env.PROBE_TOKEN,expiresOnTimestamp:Date.now()+300000})};
const client=new ServiceBusClient('${hostname}',credential,{customEndpointAddress:process.env.PROBE_ENDPOINT,retryOptions:{maxRetries:0,timeoutInMs:3000}});
const receiver=client.createReceiver('document-failures',{receiveMode:'peekLock'});
try {
 const start=Date.now();const partial=await receiver.receiveMessages(5,{maxWaitTimeInMs:1000});
 assert.equal(partial.length,1);await receiver.completeMessage(partial[0]);
 const empty=await receiver.receiveMessages(5,{maxWaitTimeInMs:1000});assert.equal(empty.length,0);
 console.log(JSON.stringify({partial:partial.length,empty:empty.length,elapsedMs:Date.now()-start}));
}finally{await receiver.close();await client.close();}`;
    const batch = await exec(process.execPath, ['--input-type=module', '-e', partialSource], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, PROBE_TOKEN: await f.token(), PROBE_ENDPOINT: `sb://127.0.0.1:${gateway.port}` },
      timeout: 10000, maxBuffer: 65536 });
    const batchResult = JSON.parse(batch.stdout.trim());
    assert.equal(batchResult.partial, 1); assert.equal(batchResult.empty, 0);
    assert.ok(batchResult.elapsedMs < 6000, 'Partial and empty batches must finish without unrelated traffic');
    assert.deepEqual(operations[0], { operation: 'deadLetter', metadata: {
      reason: 'DocumentProcessingFailed', description: 'Controlled protocol test' } });
  });

  test('one SDK connection can recycle more than sixteen sender and receiver links', { timeout: 45000 }, async t => {
    const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'gs-bus-recycle-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cert = join(directory, 'ca.pem'), key = join(directory, 'key.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname},IP:127.0.0.1`]);
    const receiverRole = `${queueId}/providers/Microsoft.Authorization/roleAssignments/33333333-3333-4333-8333-333333333333`.toLowerCase();
    f.store.resources.set(receiverRole, { id: receiverRole, type: 'Microsoft.Authorization/roleAssignments',
      properties: { scope: queueId, principalId: principal,
        roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${serviceBusRoles.receiver}` } });
    let sent = 0;
    const gateway = await createServiceBusAmqpGateway({ store: f.store, trusts: [f.trust], namespaceId,
      tls: { cert: await readFile(cert), key: await readFile(key) }, send: async () => { sent++; }, receive: async () => null });
    t.after(() => gateway.dispose());
    const source = `import { ServiceBusClient } from '@azure/service-bus';
const client = new ServiceBusClient('${hostname}', {getToken:async()=>({token:process.env.PROBE_TOKEN,expiresOnTimestamp:Date.now()+300000})},
 {customEndpointAddress:process.env.PROBE_ENDPOINT,retryOptions:{maxRetries:0,timeoutInMs:2000}});
try { for(let i=0;i<20;i++) {
 const sender=client.createSender('document-failures');
 try {await sender.sendMessages({body:{cycle:i}});} finally {await sender.close();}
 const receiver=client.createReceiver('document-failures');
 try {const messages=await receiver.receiveMessages(1,{maxWaitTimeInMs:100});if(messages.length)throw Error('Unexpected message');}
 finally {await receiver.close();}
}
const held=[]; let rejected=false;
try {for(let i=0;i<17;i++){const sender=client.createSender('document-failures');held.push(sender);await sender.sendMessages({body:{held:i}});}}
catch {rejected=true;} finally {await Promise.allSettled(held.map(sender=>sender.close()));}
if(!rejected)throw Error('Simultaneous-link guard was bypassed');
console.log('twenty-cycles-completed-and-active-limit-enforced'); } finally {await client.close();}`;
    const result = await exec(process.execPath, ['--input-type=module', '-e', source], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, PROBE_TOKEN: await f.token(), PROBE_ENDPOINT: `sb://127.0.0.1:${gateway.port}` },
      timeout: 40000, maxBuffer: 65536 });
    assert.equal(result.stdout.trim(), 'twenty-cycles-completed-and-active-limit-enforced');
    assert.ok(sent >= 20 && sent < 37);
  });
});
