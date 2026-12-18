// Child-process probe: the SDK needs the gateway CA through NODE_EXTRA_CA_CERTS.
import { ServiceBusClient } from '@azure/service-bus';

const credential = { getToken: async () => ({ token: process.env.PROBE_TOKEN, expiresOnTimestamp: Date.now() + 600000 }) };
const client = new ServiceBusClient(process.env.PROBE_HOST, credential,
  { customEndpointAddress: process.env.PROBE_ENDPOINT, retryOptions: { maxRetries: 0, timeoutInMs: 5000 } });
const queue = 'tickets', result = {};
const outcome = async action => { try { await action(); return 'ok'; } catch (error) { return error.code === 'GeneralError' ? error.message.split(':')[0] : error.code ?? error.name; } };
try {
  if (process.env.GLOBALSTACK_SERVICE_BUS_PYTHON) {
    const bridge = await client.acceptSession(queue, 'bridge');
    const [received] = await bridge.receiveMessages(1, { maxWaitTimeInMs: 4000 });
    result.handoff = [received.messageId, Buffer.from(received.body).toString()];
    await bridge.completeMessage(received);
    await bridge.close();
  }
  const sender = client.createSender(queue);
  result.sendWithoutSession = await outcome(() => sender.sendMessages({ body: 'orphan', messageId: 'orphan' }));
  await sender.sendMessages([
    { body: { ticket: 1 }, sessionId: 'customer-a', messageId: 'a1' },
    { body: { ticket: 1 }, sessionId: 'customer-b', messageId: 'b1' },
    { body: { ticket: 2 }, sessionId: 'customer-a', messageId: 'a2' },
    { body: { ticket: 3 }, sessionId: 'customer-a', messageId: 'a3' },
    { body: { ticket: 2 }, sessionId: 'customer-b', messageId: 'b2' },
  ]);
  result.plainReceiver = await outcome(async () => {
    const plain = client.createReceiver(queue);
    try { await plain.receiveMessages(1, { maxWaitTimeInMs: 1000 }); } finally { await plain.close(); }
  });

  const a = await client.acceptSession(queue, 'customer-a');
  result.acceptedSession = a.sessionId;
  result.lockedUntilFuture = a.sessionLockedUntilUtc > new Date();
  result.secondLock = await outcome(() => client.acceptSession(queue, 'customer-a'));
  const first = await a.receiveMessages(2, { maxWaitTimeInMs: 2000 });
  result.firstBatch = first.map(message => `${message.sessionId}:${message.messageId}`);
  await a.completeMessage(first[0]);
  await a.abandonMessage(first[1]);
  const again = await a.receiveMessages(2, { maxWaitTimeInMs: 2000 });
  result.afterAbandon = again.map(message => `${message.messageId}:${message.deliveryCount}`);
  for (const message of again) await a.completeMessage(message);
  await a.setSessionState(JSON.stringify({ step: 'approved' }));
  result.state = (await a.getSessionState()).toString();
  const before = a.sessionLockedUntilUtc.getTime();
  await new Promise(done => setTimeout(done, 20));
  await a.renewSessionLock();
  result.renewed = a.sessionLockedUntilUtc.getTime() > before;
  await a.close();

  const next = await client.acceptNextSession(queue);
  result.nextSession = next.sessionId;
  const poison = (await next.receiveMessages(1, { maxWaitTimeInMs: 2000 }))[0];
  result.poison = poison.messageId;
  await next.deadLetterMessage(poison, { deadLetterReason: 'PoisonTicket', deadLetterErrorDescription: 'Unparseable ticket' });
  const remaining = await next.receiveMessages(1, { maxWaitTimeInMs: 2000 });
  result.remaining = remaining.map(message => message.messageId);
  await next.abandonMessage(remaining[0]);
  await next.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await client.acceptSession(queue, 'customer-b');
    const [message] = await retry.receiveMessages(1, { maxWaitTimeInMs: 2000 });
    await retry.abandonMessage(message);
    await retry.close();
  }
  result.noSession = await outcome(() => client.acceptNextSession(queue));

  const dlq = client.createReceiver(queue, { subQueueType: 'deadLetter' });
  const dead = await dlq.receiveMessages(5, { maxWaitTimeInMs: 2000 });
  result.deadLetter = dead.map(message => `${message.messageId}:${message.deadLetterReason}`);
  for (const message of dead) await dlq.completeMessage(message);
  await dlq.close();
} catch (error) { result.error = `${error.code ?? error.name}: ${error.message}`; }
finally { await client.close(); }
console.log(JSON.stringify(result));
