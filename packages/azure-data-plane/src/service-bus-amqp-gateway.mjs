import assert from 'node:assert/strict';
import rhea from 'rhea';
import { createServiceBusReceiveLinks } from './service-bus-receive-links.mjs';
import { createServiceBusTokenAuthorizer } from './service-bus-token-auth.mjs';
import { createServiceBusSessionLinks, hasSessionFilter } from './service-bus-session-links.mjs';

const denied = { condition: 'amqp:unauthorized-access', description: 'The current workload identity is not authorized for this queue.' };
const unsupported = { condition: 'amqp:not-implemented', description: 'This local AMQP gateway currently supports authenticated queue sending only.' };

const notAllowed = description => ({ condition: 'amqp:not-allowed', description });
// A peer that attaches with snd-settle-mode settled sends every transfer settled and expects no disposition.
const settledMode = link => link.remote?.attach?.snd_settle_mode === 1;
const acknowledge = context => { if (!settledMode(context.receiver) && !context.delivery.remote_settled) context.delivery.accept(); };

function decodeMessages(context, sessionQueue = false) {
  const encodedBytes = Buffer.isBuffer(context.message) ? context.message.length : rhea.message.encode(context.message).length;
  assert.ok(encodedBytes <= 256 * 1024, 'Aggregate message size exceeds the gateway limit');
  let messages;
  if (context.format === 2147563264) {
    const batch = rhea.message.decode(context.message).body;
    assert.equal(batch?.typecode, 0x75);
    const parts = batch.multiple ? batch.content : [batch.content];
    assert.ok(parts.length > 0 && parts.length <= 100);
    messages = parts.map(part => rhea.message.decode(part));
  } else {
    assert.ok(context.format === undefined || context.format === 0);
    messages = [context.message];
  }
  return messages.map(message => {
    assert.ok((sessionQueue || !message.group_id) && !message.reply_to && Object.keys(message.message_annotations ?? {}).length === 0
      && !message.transaction_id, 'Unsupported message semantics');
    if (sessionQueue) {
      if (typeof message.group_id !== 'string' || !message.group_id.length) throw Object.assign(new Error('missing session'), { sessionMissing: true });
      return { sessionId: message.group_id, message };
    }
    const section = message.body;
    assert.ok(section?.typecode === 0x75 && !section.multiple && Buffer.isBuffer(section.content));
    assert.ok(section.content.length <= 256 * 1024);
    return { body: section.content, messageId: message.message_id, correlationId: message.correlation_id,
      contentType: message.content_type, subject: message.subject, applicationProperties: message.application_properties,
      ...(message.ttl === undefined ? {} : { timeToLive: message.ttl }) };
  });
}

// Operator-selected backend transport is never derived from a client address.
// Backend credentials stay outside this listener and the workload environment.
// Service Bus offers ANONYMOUS (used by the JavaScript SDK) and MSSBCBS (used by the .NET AMQP client, including the
// Functions host). Neither carries a credential: both clients authenticate afterwards with a CBS put-token.
export function enableServiceBusSaslMechanisms(container) {
  container.sasl_server_mechanisms.enable_anonymous();
  container.sasl_server_mechanisms.MSSBCBS = () => ({ outcome: undefined, username: undefined,
    start() { this.outcome = true; this.username = 'cbs'; } });
  return container;
}

export async function createServiceBusAmqpGateway({ store, trusts, namespaceId, tls, host = '127.0.0.1', port = 0,
  send, receive, observe = () => {}, timeoutMs = 10000, maxBackendOperations = 16, validateQueue = () => true, sessions = null, caller = null, recordConnection }) {
  assert.equal(typeof send, 'function');
  assert.ok(receive === undefined || typeof receive === 'function');
  assert.equal(typeof validateQueue, 'function');
  assert.ok(Number.isInteger(maxBackendOperations) && maxBackendOperations >= 1 && maxBackendOperations <= 16);
  assert.ok(tls?.key && tls?.cert);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000);
  const namespaceName = /\/namespaces\/([a-z0-9-]+)$/i.exec(namespaceId ?? '')?.[1];
  assert.ok(namespaceName);
  const hostname = `${namespaceName}.servicebus.windows.net`;
  // caller: the workload this gateway serves; null for a public endpoint.
  const authorize = createServiceBusTokenAuthorizer({ store, trusts, caller });
  const queueResource = name => store.resources.get(`${namespaceId}/queues/${name}`.toLowerCase());
  const isSessionQueue = queue => queue?.properties?.requiresSession === true;
  const supported = queue => isSessionQueue(queue) ? Boolean(sessions) : validateQueue(queue) === true;
  const managementEntity = address => {
    const match = typeof address === 'string' && /^(.*)\/\$management$/i.exec(address);
    return match ? entity(match[1]) : null;
  };
  // Dead-letter subqueues of session queues are plain peek-lock queues in Azure.
  const receiveBackend = sessions || receive ? async input => {
    if (isSessionQueue(input.queueResource)) {
      if (input.subQueue !== 'deadLetter') throw new Error('Session queues require a session receiver');
      const handle = sessions.receiveDeadLetter(input.queueName, input.queueResource);
      if (!handle) return null;
      const { message } = handle;
      return { lockedUntil: handle.lockedUntil, deliveryCount: handle.deliveryCount, settle: handle.settle, close: handle.close,
        encodedAmqp: rhea.message.encode({ ...message.message, application_properties: { ...message.message.application_properties,
          ...(handle.deadLetterReason ? { DeadLetterReason: handle.deadLetterReason } : {}),
          ...(handle.deadLetterDescription ? { DeadLetterErrorDescription: handle.deadLetterDescription } : {}) },
        message_annotations: { 'x-opt-sequence-number': rhea.types.wrap_long(handle.sequenceNumber) } }).toString('base64') };
    }
    if (!receive) throw new Error('No receive backend');
    return receive(input);
  } : undefined;
  const container = rhea.create_container({ autoaccept: false, autosettle: false, credit_window: 1 });
  enableServiceBusSaslMechanisms(container);
  const connections = new Map(), sockets = new Set(), controllers = new Set();
  const evidence = recordConnection && new WeakMap();
  let inFlight = 0;
  function state(connection) {
    if (!connections.has(connection)) connections.set(connection, { grants: new Map(), reply: null, management: new Map(), pending: 0, links: new Set(), controllers: new Set() });
    return connections.get(connection);
  }
  function entity(address) {
    if (typeof address !== 'string') return null;
    try {
      // The .NET client names token audiences with the amqps scheme; the JavaScript client uses sb.
      const absolute = address.replace(/^amqps?:/i, 'sb:');
      // Relative addresses may carry a leading slash (the .NET client opens receivers on "/queue").
      const url = new URL(absolute.startsWith('sb:') ? absolute : `sb://${hostname}/${address.replace(/^\/+/, '')}`);
      if (url.protocol !== 'sb:' || url.hostname !== hostname || url.port || url.username || url.password || url.search || url.hash) return null;
      const queue = url.pathname.slice(1);
      return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,259}$/.test(queue) ? queue : null;
    } catch { return null; }
  }
  const receiveLinks = receiveBackend ? createServiceBusReceiveLinks({ container, hostname, receive: receiveBackend, observe, timeoutMs,
    authorize: async (connection, queueName) => {
      const current = connections.get(connection), grant = current?.grants.get(queueName);
      if (!grant) return null;
      const authorized = await authorize({ namespaceId, queueName, ...grant, operation: 'receive' });
      return authorized && supported(authorized.queue) && connections.get(connection) === current
        ? authorized : null;
    } }) : null;
  const sessionLinks = sessions ? createServiceBusSessionLinks({ container, sessions, observe,
    authorize: async (connection, queueName, settling = false) => {
      const current = connections.get(connection), grant = current?.grants.get(queueName);
      if (!grant) return null;
      const authorized = await authorize({ namespaceId, queueName, ...grant, operation: 'receive' });
      // A peer may close immediately after its final disposition. Validate
      // the grant presented when that disposition arrived, even after detach.
      const active = connections.get(connection);
      return authorized && supported(authorized.queue) && (active === current || (settling && !active)) ? authorized : null;
    } }) : null;
  // Bound simultaneous links without exhausting a long-lived SDK connection
  // that repeatedly opens and closes short-lived senders or receivers.
  function trackLink(connection, link) {
    const links = state(connection).links; links.add(link); return links.size;
  }
  for (const [event, field] of [['sender_close', 'sender'], ['receiver_close', 'receiver']]) {
    container.on(event, context => {
      const current = connections.get(context.connection);
      current?.links.delete(context[field]);
      if (current?.reply === context[field]) current.reply = null;
    });
  }
  // Python 7.14.3 indexes optional fields by position. Explicit defaults keep
  // the transfer payload at index 11 without changing settlement semantics.
  container.on('session_open', ({ session }) => {
    session.local.begin.handle_max = 0xffffffff;
    session.local.begin.properties = {};
    const output = session.output.bind(session);
    session.output = (frame, payload) => {
      if (payload !== undefined) frame.batchable = frame.batchable ?? false;
      return output(frame, payload);
    };
  });
  container.on('session_close', context => {
    const current = connections.get(context.connection);
    if (!current) return;
    for (const link of current.links) if (link.session === context.session) {
      current.links.delete(link);
      if (current.reply === link) current.reply = null;
    }
  });
  container.on('connection_open', context => {
    state(context.connection);
    const accepted = context.connection.remote.open.hostname === hostname;
    observe({ operation: 'connection-open', accepted, ...(accepted ? {} : { hostname: String(context.connection.remote.open.hostname ?? '').slice(0, 120) }) });
    if (!accepted) context.connection.close(denied);
  });
  container.on('protocol_error', context => observe({ operation: 'protocol-error', message: String(context.error?.message ?? context.error ?? '').slice(0, 200) }));
  container.on('sender_open', context => {
    context.sender.local.attach.properties ??= {};
    if (trackLink(context.connection, context.sender) > 16) { context.connection.close(unsupported); return; }
    observe({ operation: 'sender-link', address: context.sender.source?.address });
    // Echo the requested terminus addresses: the .NET client treats an attach without them as a refusal.
    context.sender.set_source({ address: context.sender.source?.address });
    context.sender.set_target({ address: context.sender.target?.address });
    const sourceAddress = context.sender.source?.address, plainQueue = entity(sourceAddress);
    // Request-response links ($cbs, $management) ask for settled transfers; replies must be sent settled.
    if ((sourceAddress === '$cbs' || managementEntity(sourceAddress)) && settledMode(context.sender)) context.sender.local.attach.snd_settle_mode = 1;
    if (sourceAddress === '$cbs') state(context.connection).reply = context.sender;
    else if (managementEntity(sourceAddress)) state(context.connection).management.set(context.sender.target?.address, context.sender);
    else if (plainQueue && (hasSessionFilter(context.sender.source) || isSessionQueue(queueResource(plainQueue)))) {
      const queue = queueResource(plainQueue);
      observe({ operation: 'session-link', queue: plainQueue, sessionQueue: isSessionQueue(queue), filter: hasSessionFilter(context.sender.source) });
      if (!isSessionQueue(queue)) context.sender.close(notAllowed('It is not possible for an entity that does not require sessions to create a sessionful message receiver.'));
      else if (!hasSessionFilter(context.sender.source)) context.sender.close(notAllowed('It is not possible for an entity that requires sessions to create a non-sessionful message receiver.'));
      else if (!sessionLinks) context.sender.close(unsupported);
      else sessionLinks.open({ sender: context.sender, connection: context.connection, queueName: plainQueue, queueResource: queue,
        grant: state(context.connection).grants.get(plainQueue) });
    }
    else if (!receiveLinks?.open(context.sender, context.connection)) {
      observe({ operation: 'receive-link-refused', address: sourceAddress, queue: plainQueue ?? null, filters: Object.keys(context.sender.source?.filter ?? {}) });
      context.sender.close(unsupported);
    }
  });
  container.on('receiver_open', context => {
    context.receiver.local.attach.max_message_size = 256 * 1024;
    context.receiver.local.attach.properties ??= {};
    if (trackLink(context.connection, context.receiver) > 16) { context.connection.close(unsupported); return; }
    observe({ operation: 'receiver-link', address: context.receiver.target?.address });
    context.receiver.set_source({ address: context.receiver.source?.address });
    context.receiver.set_target({ address: context.receiver.target?.address });
    if (settledMode(context.receiver)) context.receiver.local.attach.snd_settle_mode = 1;
    const targetAddress = context.receiver.target?.address;
    if (targetAddress !== '$cbs' && !entity(targetAddress) && !managementEntity(targetAddress)) context.receiver.close(unsupported);
  });
  container.on('message', context => {
    void (async () => {
      const current = state(context.connection), address = context.receiver.target?.address;
      if (address === '$cbs') {
        const message = context.message, properties = message.application_properties ?? {}, queueName = entity(properties.name) ?? managementEntity(properties.name) ?? receiveLinks?.entity(properties.name)?.queueName;
        let authorization, generation, unsupportedConfiguration = false;
        if (queueName && properties.operation === 'put-token' && properties.type === 'jwt' && typeof message.body === 'string') {
          authorization = `Bearer ${message.body}`;
          generation = await authorize({ namespaceId, queueName, authorization, operation: 'connect' });
          if (generation && !supported(generation.queue)) { generation = null; unsupportedConfiguration = true; }
          if (!current.grants.has(queueName) && current.grants.size >= 8) generation = null;
        }
        if (connections.get(context.connection) !== current) return;
        const reply = current.reply?.sendable() ? current.reply : null;
        const accepted = Boolean(generation && reply);
        if (authorization && !accepted) current.grants.delete(queueName);
        if (reply) reply.send({ correlation_id: message.message_id,
          // AMQP int, not the uint rhea picks for a positive number: the .NET client unboxes status-code as int.
          application_properties: { 'status-code': rhea.types.wrap_int(accepted ? 202 : unsupportedConfiguration ? 501 : 401),
            'status-description': accepted ? 'Accepted' : unsupportedConfiguration ? 'Unsupported queue configuration' : 'Unauthorized' } });
        if (accepted) current.grants.set(queueName, { authorization, generation });
        evidence?.get(context.connection.socket)?.(generation?.queue.id ?? (queueName && queueResource(queueName)?.id), generation?.principal, accepted);
        if (!reply) { observe({ operation: 'authenticate', accepted, reason: 'no-reply-link', queue: queueName ?? null }); context.receiver.close(denied); return; }
        acknowledge(context);
        observe({ operation: 'authenticate', accepted, queue: queueName,
          ...(accepted ? {} : { name: String(properties.name ?? '').replace(/^[a-z]+:\/\/[^/]+/i, ''), type: properties.type ?? null, bodyType: typeof message.body }) });
        return;
      }
      const managed = managementEntity(address);
      if (managed) { await manage(context, current, managed); return; }
      const queueName = entity(address), grant = current.grants.get(queueName);
      const authorized = grant && await authorize({ namespaceId, queueName, ...grant, operation: 'send' });
      if (!authorized || !supported(authorized.queue) || connections.get(context.connection) !== current) {
        context.delivery.reject(denied); observe({ operation: 'send', accepted: false, queue: queueName }); return;
      }
      const encodedBytes = Buffer.isBuffer(context.message) ? context.message.length : rhea.message.encode(context.message).length;
  assert.ok(encodedBytes <= 256 * 1024, 'Aggregate message size exceeds the gateway limit');
  let messages;
      const sessionQueue = isSessionQueue(authorized.queue);
      try { messages = decodeMessages(context, sessionQueue); }
      catch (error) {
        observe({ operation: 'unsupported-message' });
        context.delivery.reject(error.sessionMissing ? notAllowed('The SessionId was not set on a message, and it cannot be sent to the entity. Entities that have session support enabled can only receive messages that have the SessionId set to a valid value.') : unsupported);
        return;
      }
      if (sessionQueue) {
        sessions.send(queueName, authorized.queue, messages);
        context.delivery.accept(); observe({ operation: 'send', accepted: true, queue: queueName, count: messages.length, session: true });
        return;
      }
      if (current.pending >= 1 || inFlight >= maxBackendOperations) { context.delivery.reject({ condition: 'amqp:resource-limit-exceeded' }); return; }
      current.pending++; inFlight++;
      const controller = new AbortController(); current.controllers.add(controller); controllers.add(controller);
      let timer;
      const aborted = new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('Send cancelled or timed out')), { once: true });
        timer = setTimeout(() => controller.abort(), timeoutMs);
      });
      const backend = Promise.resolve().then(() => send({ queueName, queueResource: authorized.queue, messages, signal: controller.signal }));
      const release = () => {
        current.pending--; inFlight--; current.controllers.delete(controller); controllers.delete(controller);
      };
      // A frontend timeout does not prove that a backend operation stopped.
      // Retain admission until the actual operation settles, including when a
      // backend ignores cancellation. Disposal is required to recover a stall.
      void backend.then(release, release);
      try {
        await Promise.race([backend, aborted]);
        if (controller.signal.aborted || !connections.has(context.connection)) return;
        context.delivery.accept(); observe({ operation: 'send', accepted: true, queue: queueName, count: messages.length });
      } catch { context.delivery.reject({ condition: 'amqp:internal-error', description: 'The configured broker did not acknowledge the send.' });
        observe({ operation: 'send', accepted: false, queue: queueName, outcome: 'unconfirmed' }); }
      finally { clearTimeout(timer); }
    })().catch(() => { context.delivery.reject({ condition: 'amqp:internal-error' }); });
  });
  async function manage(context, current, queueName) {
    const request = context.message, operation = request.application_properties?.operation;
    const reply = current.management.get(request.reply_to);
    const respond = (statusCode, statusDescription, body) => {
      if (reply?.sendable()) reply.send({ correlation_id: request.message_id, to: request.reply_to,
        application_properties: { statusCode: rhea.types.wrap_int(statusCode), statusDescription, 'status-code': rhea.types.wrap_int(statusCode), 'status-description': statusDescription }, body });
    };
    acknowledge(context);
    const grant = current.grants.get(queueName);
    const authorized = grant && await authorize({ namespaceId, queueName, ...grant, operation: 'receive' });
    if (!authorized || !supported(authorized.queue)) return respond(401, 'Unauthorized');
    try {
      const result = sessionLinks?.manage(context.connection, queueName, operation, request.body);
      if (result === undefined) return respond(501, `The management operation ${operation} is not implemented by this local gateway.`);
      respond(200, 'OK', result);
    } catch (error) { respond(410, error.message); }
    observe({ operation: 'management', request: operation, queue: queueName });
  }
  function disconnect(context) {
    for (const controller of connections.get(context.connection)?.controllers ?? []) controller.abort();
    connections.delete(context.connection);
  }
  container.on('connection_close', disconnect);
  container.on('disconnected', disconnect);
  // Protocol errors remain per-connection failures and never expose tokens.
  for (const name of ['connection_error', 'session_error', 'receiver_error', 'sender_error', 'error']) container.on(name, () => {});
  // Python SDK 7.14.3 reads OPEN field 9 directly even if optional trailing fields are absent.
  const server = container.listen({ transport: 'tls', key: tls.key, cert: tls.cert, host, port,
    properties: { product: 'GlobalStack' }, handshakeTimeout: 5000, max_frame_size: 256 * 1024, max_message_size: 256 * 1024, idle_time_out: 30000 });
  server.maxConnections = 16;
  if (recordConnection) {
    const [accept] = server.listeners('secureConnection');
    server.off('secureConnection', accept);
    server.on('secureConnection', function recorded(socket) {
      const record = recordConnection(socket, 'amqp', 'serviceBus', namespaceId);
      if (record === null) return socket.destroy();
      evidence.set(socket, record);
      accept.call(this, socket);
    });
  }
  server.on('secureConnection', socket => {
    sockets.add(socket); let bytes = 0;
    // A per-connection lifetime limit also bounds fragmented messages before
    // rhea emits them. Reconnection is required after this local transport cap.
    socket.on('data', chunk => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) socket.destroy(); });
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  return { port: server.address().port, hostname,
    async dispose() {
      for (const controller of controllers) controller.abort();
      sessionLinks?.dispose();
      try { await receiveLinks?.dispose(); }
      finally { for (const socket of sockets) socket.destroy(); connections.clear(); await new Promise(resolve => server.close(resolve)); }
    } };
}
