import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import rhea from 'rhea';

const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), ms); })]).finally(() => clearTimeout(timer));
};

function sasToken(audience, keyName, key) {
  const expiry = Math.floor(Date.now() / 1000) + 600, encoded = encodeURIComponent(audience);
  return `SharedAccessSignature sr=${encoded}&sig=${encodeURIComponent(createHmac('sha256', key).update(`${encoded}\n${expiry}`).digest('base64'))}&se=${expiry}&skn=${keyName}`;
}
export const parse = connectionString => Object.fromEntries(connectionString.split(';').filter(Boolean).map(part => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]));

/** An AMQP 1.0 connection authorized the way the Azure SDKs do it: ANONYMOUS SASL, then a SAS token put to $cbs. */
export async function amqp({ signal, ...options }, { connectionString, entity }) {
  signal?.throwIfAborted();
  const { Endpoint, SharedAccessKeyName, SharedAccessKey } = parse(connectionString);
  const connection = rhea.create_container({ id: `gs-test-${Math.random().toString(16).slice(2)}` }).connect({ reconnect: false, ...options });
  let interrupt;
  const failed = new Promise((_, reject) => {
    if (signal) interrupt = addAbortListener(signal, () => reject(signal.reason));
    const fail = context => reject(Object.assign(new Error(`${context.connection?.error?.condition ?? 'disconnected'}: ${context.connection?.error?.description ?? context.error?.message ?? ''}`),
      { condition: context.connection?.error?.condition }));
    for (const name of ['connection_error', 'connection_close', 'disconnected']) connection.on(name, fail);
  });
  failed.catch(() => {});
  const link = (item, kind) => new Promise((_, reject) => item.once(`${kind}_error`, context => reject(new Error(`${context[kind].error?.condition}: ${context[kind].error?.description}`))));
  const step = (promise, what, ...others) => within(Promise.race([promise, failed, ...others]), 20000, what);
  const close = () => { interrupt?.[Symbol.dispose](); connection.close(); };
  try {
    await step(once(connection, 'connection_open'), 'AMQP open');
    const sender = connection.open_sender({ target: { address: '$cbs' } }), receiver = connection.open_receiver({ source: { address: '$cbs' }, target: { address: 'cbs-reply' } });
    await step(Promise.all([once(sender, 'sendable'), once(receiver, 'receiver_open')]), 'CBS links');
    const audience = `${Endpoint.replace(/\/?$/, '/')}${entity}`;
    const reply = once(receiver, 'message');
    sender.send({ message_id: 'put-token', reply_to: 'cbs-reply', application_properties: { operation: 'put-token', type: 'servicebus.windows.net:sastoken', name: audience },
      body: sasToken(audience, SharedAccessKeyName, SharedAccessKey) });
    const [{ message }] = await step(reply, 'CBS reply');
    assert.ok([200, 202].includes(message.application_properties['status-code']), `CBS answered ${message.application_properties['status-code']}`);
  } catch (error) { close(); throw error; }
  return {
    async send(address, body) {
      signal?.throwIfAborted();
      const sender = connection.open_sender({ target: { address } }), broken = link(sender, 'sender');
      broken.catch(() => {});
      await step(once(sender, 'sendable'), `sender to ${address}`, broken);
      const settled = new Promise((resolve, reject) => { sender.once('accepted', resolve); sender.once('rejected', () => reject(new Error('The message was rejected'))); });
      sender.send({ body });
      await step(settled, `send to ${address}`, broken);
      sender.close();
    },
    async receive(source, wanted = () => true) {
      signal?.throwIfAborted();
      const receiver = connection.open_receiver({ source, credit_window: 10 }), broken = link(receiver, 'receiver');
      broken.catch(() => {});
      const found = new Promise(resolve => receiver.on('message', context => { context.delivery.accept(); if (wanted(context.message.body)) resolve(context.message.body); }));
      try { return await step(found, `receive from ${source.address}`, broken); } finally { receiver.close(); }
    },
    close,
  };
}

export async function queueRoundTrip(options, connectionString, queue, text) {
  const client = await amqp(options, { connectionString, entity: queue });
  try { await client.send(queue, text); return await client.receive({ address: queue }); } finally { client.close(); }
}
export async function hubRoundTrip(options, connectionString, hub, text, consumerGroup = '$Default') {
  const client = await amqp(options, { connectionString, entity: hub });
  try {
    await client.send(`${hub}/Partitions/0`, text);
    // Reads the partition from its start and skips events of earlier round trips.
    return await client.receive({ address: `${hub}/ConsumerGroups/${consumerGroup}/Partitions/0`, filter: rhea.filter.selector("amqp.annotation.x-opt-offset > '-1'") }, body => body === text);
  } finally { client.close(); }
}
export async function eventually(task, ms, what, signal) {
  const deadline = Date.now() + ms;
  for (let last; ; ) {
    signal?.throwIfAborted();
    try { return await task(); } catch (error) { last = error; }
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw new Error(`${what}: ${last.message}`);
    await sleep(2000, undefined, { signal });
  }
}

// Namespace creation can return before its children are writable.
export async function waitForNamespace(arm, path, signal) {
  await eventually(async () => {
    const result = await arm('GET', path);
    assert.equal(result.status, 200);
    assert.equal(result.body.properties.provisioningState, 'Succeeded');
  }, 30000, 'Namespace provisioning did not complete', signal);
}
