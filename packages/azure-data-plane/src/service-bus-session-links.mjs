import rhea from 'rhea';
import { ServiceBusSessionError } from './service-bus-sessions.mjs';

export const sessionFilterName = 'com.microsoft:session-filter';
const lockLost = { condition: 'com.microsoft:session-lock-lost', description: 'The session lock has expired.' };
const unauthorized = { condition: 'amqp:unauthorized-access', description: 'The current identity is not authorized for this queue.' };

export function ticks(ms) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigInt64BE(BigInt(ms) * 10000n + 621355968000000000n);
  return rhea.types.wrap_long(buffer);
}

// Service Bus answers an unsettled disposition with the outcome it applied; the .NET client fails the
// settlement when the reply carries no outcome.
export function settlementOutcome(operation) {
  const outcome = operation === 'complete' ? rhea.message.accepted() : operation === 'deadLetter' ? rhea.message.rejected() : rhea.message.modified();
  return outcome.described();
}

function filterValue(filter) {
  const value = filter?.[sessionFilterName];
  const unwrapped = value && typeof value === 'object' && 'value' in value ? value.value : value;
  return unwrapped === undefined || unwrapped === null ? null : String(unwrapped);
}

export function hasSessionFilter(source) {
  return Boolean(source?.filter && Object.hasOwn(source.filter, sessionFilterName));
}

// Session receivers: the attach response names the accepted session and its
// lock expiry; deliveries come in order from that session only.
export function createServiceBusSessionLinks({ container, sessions, authorize, observe = () => {} }) {
  const links = new Map(), deliveries = new Map();
  const usable = link => !link.closed && links.get(link.sender) === link;
  function close(link, error) {
    if (link.closed) return;
    observe({ operation: 'session-link-closed', queue: link.queueName, condition: error?.condition ?? null, byGateway: Boolean(error) });
    link.closed = true; clearTimeout(link.timer); links.delete(link.sender);
    for (const [delivery, record] of deliveries) if (record.link === link) deliveries.delete(delivery);
    // A receiver can detach in the same frame batch as its final disposition.
    // Let an already submitted settlement finish authorization before releasing.
    if (!link.settling) sessions.release(link.queueName, link.sessionId, link);
    if (error) link.sender.close(error);
  }
  function arm(link, lockedUntil) {
    clearTimeout(link.timer);
    link.lockedUntil = lockedUntil;
    link.timer = setTimeout(() => close(link, lockLost), Math.max(1, lockedUntil - Date.now()));
    link.timer.unref?.();
  }
  function pump(link) {
    if (!usable(link) || !link.authorized || link.scheduled) return;
    // rhea consumes credit only when the transfer is written, so send one
    // delivery per turn to keep within the receiver's credit.
    if (link.sender.sendable() && link.sender._draining !== true) {
      let next;
      try { next = sessions.next(link.queueName, link.sessionId, link); }
      catch { close(link, lockLost); return; }
      if (!next) return void (link.sender._draining === true && drained(link));
      const message = { ...next.message, delivery_count: next.deliveryCount - 1,
        message_annotations: { ...next.message.message_annotations,
          'x-opt-locked-until': rhea.types.wrap_timestamp(next.lockedUntil),
          'x-opt-sequence-number': rhea.types.wrap_long(next.sequenceNumber),
          'x-opt-enqueued-time': rhea.types.wrap_timestamp(next.enqueuedAt) } };
      deliveries.set(link.sender.send(message, next.lockToken), { link, lockToken: next.lockToken });
      observe({ operation: 'receive', accepted: true, queue: link.queueName, session: true });
      link.scheduled = true;
      setImmediate(() => { link.scheduled = false; pump(link); });
      return;
    }
    if (link.sender._draining === true) drained(link);
  }
  function drained(link) {
    link.sender.set_drained(true);
    link.sender.connection._register();
  }
  const waiting = new Set();
  let pollTimer = null;
  // rhea answers an attach on the next write; clearing the pending open holds the reply until sender.open().
  function deferAttach(sender) { sender.state.local_open = false; sender.state.open_requests = 0; }
  function schedule() {
    if (pollTimer || !waiting.size) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      for (const waiter of [...waiting]) {
        if (waiter.sender.is_closed?.() || waiter.connection.is_closed?.()) { waiting.delete(waiter); continue; }
        let accepted = null;
        try { accepted = sessions.accept(waiter.queueName, waiter.queueResource, null, waiter.link); } catch { accepted = null; }
        if (accepted) { waiting.delete(waiter); waiter.sender.open(); complete(waiter.link, accepted); }
        else if (Date.now() >= waiter.deadline) { waiting.delete(waiter); waiter.expire(); }
      }
      schedule();
    }, 250);
    pollTimer.unref?.();
  }
  function open({ sender, connection, queueName, queueResource, grant }) {
    const remote = sender.remote.attach;
    const reject = error => { observe({ operation: 'session-link-refused', queue: queueName, condition: error?.condition, settle: [remote.snd_settle_mode, remote.rcv_settle_mode] });
      // A null source marks the attach as refused; the .NET client then fails the accept with the detach error
      // instead of treating the link as open and reading a session filter that is not there.
      sender.local.attach.source = null; setImmediate(() => sender.close(error)); return true; };
    // An absent snd-settle-mode means mixed (the .NET client's default); the gateway always sends unsettled.
    if (![0, 2, undefined, null].includes(remote.snd_settle_mode) || remote.rcv_settle_mode !== 1) return reject({ condition: 'amqp:not-implemented',
      description: 'Session receivers support peek-lock settlement only.' });
    if (!grant) return reject(unauthorized);
    const requested = filterValue(sender.source.filter);
    const link = { sender, connection, queueName, closed: false, authorized: false };
    let accepted;
    try { accepted = sessions.accept(queueName, queueResource, requested, link); }
    catch (error) {
      return reject(error instanceof ServiceBusSessionError ? { condition: error.condition, description: error.message }
        : { condition: 'amqp:internal-error', description: 'The session could not be accepted.' });
    }
    if (!accepted) {
      // Azure holds an accept-next-session attach until a session has messages, answering with a timeout
      // just before the client's own operation timeout; a client that times out first stops accepting.
      const timeoutMs = Math.max(Math.min(Number(remote.properties?.['com.microsoft:timeout'] ?? 60000), 300000) - 5000, 1000);
      deferAttach(sender);
      waiting.add({ link, sender, connection, queueName, queueResource, deadline: Date.now() + timeoutMs,
        expire: () => { sender.open(); reject({ condition: 'com.microsoft:timeout', description: 'No unlocked sessions were available.' }); } });
      schedule();
      return true;
    }
    return complete(link, accepted);
  }
  // Answers a held session attach once a session is accepted.
  function complete(link, accepted) {
    const { sender, connection, queueName } = link;
    link.sessionId = accepted.sessionId;
    sender.local.attach.snd_settle_mode = 0; sender.local.attach.rcv_settle_mode = 1;
    sender.set_source({ address: sender.source.address, filter: { [sessionFilterName]: accepted.sessionId } });
    sender.local.attach.properties = { 'com.microsoft:locked-until-utc': ticks(accepted.lockedUntil) };
    links.set(sender, link); arm(link, accepted.lockedUntil);
    observe({ operation: 'accept-session', queue: queueName });
    void authorize(connection, queueName).then(ok => {
      if (!ok) return close(link, unauthorized);
      link.authorized = true; pump(link);
    }, () => close(link, unauthorized));
    return true;
  }
  function owner(connection, queueName, sessionId) {
    for (const link of links.values()) if (link.connection === connection && link.queueName === queueName && link.sessionId === sessionId) return link;
    return null;
  }
  // Management operations on an accepted session, from the same connection.
  function manage(connection, queueName, operation, body) {
    const sessionId = String(body?.['session-id'] ?? '');
    const link = owner(connection, queueName, sessionId);
    if (!link) throw new ServiceBusSessionError('com.microsoft:session-lock-lost', 'The session lock was lost. Request a new session receiver.');
    if (operation === 'com.microsoft:renew-session-lock') {
      const lockedUntil = sessions.renew(queueName, sessionId, link); arm(link, lockedUntil);
      return { expiration: new Date(lockedUntil) };
    }
    if (operation === 'com.microsoft:get-session-state') {
      const state = sessions.getState(queueName, sessionId, link);
      return { 'session-state': state ?? null };
    }
    if (operation === 'com.microsoft:set-session-state') {
      const value = body['session-state'];
      sessions.setState(queueName, sessionId, link, value === null || value === undefined ? null : Buffer.from(value));
      return {};
    }
    return undefined;
  }
  async function settle(context, operation) {
    const record = deliveries.get(context.delivery);
    if (!record) return;
    deliveries.delete(context.delivery);
    const { link } = record, state = context.delivery.remote_state;
    link.settling = (link.settling ?? 0) + 1;
    try {
      if (!await authorize(link.connection, link.queueName, true)) return close(link, unauthorized);
      const info = state?.error?.info;
      sessions.settle(link.queueName, link.sessionId, link, record.lockToken, operation,
        operation === 'deadLetter' ? { reason: info?.DeadLetterReason, description: info?.DeadLetterErrorDescription } : undefined);
      if (!link.closed) context.delivery.update(true, settlementOutcome(operation));
      observe({ operation: 'settle', accepted: true, settlement: operation, queue: link.queueName, session: true });
      pump(link);
    } catch (error) {
      close(link, error instanceof ServiceBusSessionError ? { condition: error.condition, description: error.message } : lockLost);
    } finally {
      link.settling -= 1;
      if (link.closed && !link.settling) sessions.release(link.queueName, link.sessionId, link);
    }
  }
  for (const [event, operation] of [['accepted', 'complete'], ['released', 'abandon'], ['modified', 'abandon'], ['rejected', 'deadLetter']]) {
    container.on(event, context => { if (deliveries.has(context.delivery)) void settle(context, operation); });
  }
  container.on('sendable', context => { const link = links.get(context.sender); if (link) pump(link); });
  container.on('sender_flow', context => { const link = links.get(context.sender); if (link) pump(link); });
  container.on('sender_close', context => { const link = links.get(context.sender); if (link) close(link); });
  container.on('session_close', context => { for (const link of links.values()) if (link.sender.session === context.session) close(link); });
  for (const event of ['connection_close', 'disconnected']) container.on(event, context => {
    for (const link of links.values()) if (link.connection === context.connection) close(link);
  });
  return { open, manage, dispose() { clearTimeout(pollTimer); pollTimer = null; waiting.clear(); for (const link of [...links.values()]) close(link); } };
}
