import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import rhea from 'rhea';
import { settlementOutcome } from './service-bus-session-links.mjs';

const unauthorized = { condition: 'amqp:unauthorized-access', description: 'The current identity is not authorized for this queue.' };
const unsupported = { condition: 'amqp:not-implemented', description: 'This receiver supports live peek-lock settlement only.' };
const lockLost = { condition: 'com.microsoft:message-lock-lost', description: 'The delivery lock is no longer usable.' };

// The backend owns queue state and live transactions. These maps contain only
// bounded transport handles, scoped to their authenticated connection and link.
export function createServiceBusReceiveLinks({ container, hostname, receive, authorize, observe = () => {},
  timeoutMs = 15000, maxLocks = 8 }) {
  assert.equal(typeof receive, 'function'); assert.equal(typeof authorize, 'function');
  assert.ok(Number.isInteger(maxLocks) && maxLocks >= 1 && maxLocks <= 8);
  const links = new Map(), deliveries = new Map(), pending = new Set();
  let admitted = 0, disposed = false;
  const track = promise => { pending.add(promise); void promise.then(() => pending.delete(promise), () => pending.delete(promise)); return promise; };
  function entity(address) {
    if (typeof address !== 'string') return null;
    try {
      const url = new URL(address.startsWith('sb:') ? address : `sb://${hostname}/${address}`);
      if (url.protocol !== 'sb:' || url.hostname !== hostname || url.port || url.username || url.password || url.search || url.hash) return null;
      const match = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,259})(\/\$DeadLetterQueue)?$/i.exec(url.pathname);
      return match ? { queueName: match[1], subQueue: match[2] ? 'deadLetter' : undefined } : null;
    } catch { return null; }
  }
  const usable = link => !disposed && !link.closed && links.get(link.sender) === link;
  async function allowed(link, generation) {
    if (!usable(link)) return null;
    const current = await authorize(link.connection, link.queueName);
    if (!current || !usable(link) || generation && (current.principal !== generation.principal
      || current.namespace !== generation.namespace || current.queue !== generation.queue)) return null;
    return current;
  }
  function wakeWaitingLinks() {
    for (const link of links.values()) if (usable(link) && !link.draining) track(pump(link)).catch(() => {});
  }
  async function closeHandle(record) {
    if (record.closing) return record.closing;
    record.closing = (async () => {
      clearTimeout(record.timer);
      try { await record.handle.close(); }
      finally {
        // close() must prove the underlying process/session is gone. A rejected
        // close retains admission and forces operator teardown of the backend.
      }
      deliveries.delete(record.delivery); record.link.records.delete(record); admitted--; wakeWaitingLinks();
    })();
    return record.closing;
  }
  function closeLink(link, error) {
    if (link.closed) return;
    link.closed = true; clearTimeout(link.poll); link.acquiring?.abort(); links.delete(link.sender);
    if (error) link.sender.close(error);
    for (const record of link.records) track(closeHandle(record)).catch(() => {});
  }
  function acknowledgeDrain(link) {
    if (link.drainAcknowledged) return;
    link.drainAcknowledged = true;
    link.sender.set_drained(true);
    // rhea marks a flow frame pending without scheduling asynchronous writes.
    link.sender.connection._register();
  }
  async function pump(link) {
    if (!usable(link) || link.pumping || !link.sender.sendable() || admitted >= maxLocks) return;
    clearTimeout(link.poll); link.poll = null;
    link.pumping = true;
    try {
      while (usable(link) && link.sender.sendable() && admitted < maxLocks) {
        const generation = await allowed(link);
        if (!generation) { closeLink(link, unauthorized); return; }
        if (!usable(link) || link.draining || !link.sender.sendable() || admitted >= maxLocks) return;
        admitted++;
        const controller = new AbortController(); link.acquiring = controller;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let handle;
        try {
          handle = await receive({ queueName: link.queueName, subQueue: link.subQueue,
            queueResource: generation.queue, signal: controller.signal });
        } catch {
          admitted--; wakeWaitingLinks(); closeLink(link, { condition: 'amqp:internal-error', description: 'The configured receive backend failed.' }); return;
        } finally { clearTimeout(timer); link.acquiring = null; }
        if (!handle) {
          admitted--; wakeWaitingLinks();
          if (usable(link) && link.draining) acknowledgeDrain(link);
          else if (usable(link)) link.poll = setTimeout(() => track(pump(link)).catch(() => {}), 100);
          return;
        }
        const record = { handle, link, generation };
        link.records.add(record);
        const authorized = await allowed(link, generation);
        if (!authorized || controller.signal.aborted || !usable(link) || link.draining || !link.sender.sendable()) {
          await closeHandle(record);
          if (usable(link) && link.draining) acknowledgeDrain(link);
          return;
        }
        assert.ok(Number.isSafeInteger(handle.lockedUntil) && handle.lockedUntil > Date.now());
        assert.ok(Number.isSafeInteger(handle.deliveryCount) && handle.deliveryCount > 0);
        const encoded = Buffer.from(handle.encodedAmqp, 'base64');
        assert.ok(encoded.length > 0 && encoded.length <= 256 * 1024);
        const message = rhea.message.decode(encoded);
        message.delivery_count = handle.deliveryCount - 1;
        message.message_annotations = { ...message.message_annotations,
          'x-opt-locked-until': rhea.types.wrap_timestamp(handle.lockedUntil) };
        record.delivery = link.sender.send(message, randomBytes(16));
        deliveries.set(record.delivery, record);
        record.timer = setTimeout(() => {
          closeLink(link, lockLost);
        }, Math.max(1, handle.lockedUntil - Date.now()));
        observe({ operation: 'receive', accepted: true, queue: link.queueName, subQueue: link.subQueue });
      }
    } catch { closeLink(link, { condition: 'amqp:internal-error', description: 'The configured delivery could not be transferred.' }); }
    finally {
      link.pumping = false;
      if (usable(link) && link.draining && !link.acquiring) acknowledgeDrain(link);
      else if (usable(link) && !link.draining && link.sender.sendable() && !link.poll) {
        queueMicrotask(() => track(pump(link)).catch(() => {}));
      }
    }
  }
  function open(sender, connection) {
    const target = entity(sender.source?.address);
    if (!target) return false;
    const remote = sender.remote.attach;
    if (![0, 2, undefined, null].includes(remote.snd_settle_mode) || remote.rcv_settle_mode !== 1
      || sender.source?.filter && Object.keys(sender.source.filter).length > 0) { sender.close(unsupported); return true; }
    sender.local.attach.snd_settle_mode = 0; sender.local.attach.rcv_settle_mode = 1;
    const link = { ...target, sender, connection, records: new Set(), closed: false, draining: false, pumping: false };
    links.set(sender, link); return true;
  }
  container.on('sender_flow', context => {
    const link = links.get(context.sender); if (!link) return;
    link.draining = context.sender._draining === true;
    link.drainAcknowledged = false;
    context.sender.set_drained(false);
    if (link.draining) {
      link.acquiring?.abort();
      // Return unused credit within the SDK drain window. Admission remains
      // reserved until a cancelled acquisition returns and its handle closes.
      acknowledgeDrain(link);
    } else track(pump(link)).catch(() => {});
  });
  container.on('sendable', context => { const link = links.get(context.sender); if (link && !link.draining) track(pump(link)).catch(() => {}); });
  async function settle(context, operation) {
    const record = deliveries.get(context.delivery);
    if (!record || record.settling) return;
    record.settling = true; clearTimeout(record.timer);
    const link = record.link;
    try {
      if (Date.now() >= record.handle.lockedUntil) { closeLink(link, lockLost); return; }
      if (!await allowed(link, record.generation)) { closeLink(link, unauthorized); return; }
      const state = context.delivery.remote_state;
      let metadata;
      if (operation === 'abandon' && (state.undeliverable_here || state.delivery_failed
        || Object.keys(state.message_annotations ?? {}).length > 0)) { closeLink(link, unsupported); return; }
      if (operation === 'deadLetter') {
        const info = state.error?.info;
        if (link.subQueue || String(state.error?.condition) !== 'com.microsoft:dead-letter'
          || !info || Object.keys(info).some(key => !['DeadLetterReason', 'DeadLetterErrorDescription'].includes(key))) { closeLink(link, unsupported); return; }
        metadata = { reason: info.DeadLetterReason, description: info.DeadLetterErrorDescription ?? '' };
        if (typeof metadata.reason !== 'string' || !metadata.reason.length || metadata.reason.length > 1024
          || typeof metadata.description !== 'string' || metadata.description.length > 4096) { closeLink(link, unsupported); return; }
      }
      const result = await record.handle.settle(operation, metadata);
      assert.equal(operation === 'abandon' ? result.rollbackConfirmed : result.commitConfirmed, true);
      await closeHandle(record);
      if (!usable(link)) return;
      // The actual broker acknowledgement precedes frontend remote settlement.
      context.delivery.update(true, settlementOutcome(operation));
      observe({ operation: 'settle', accepted: true, settlement: operation, queue: link.queueName });
      track(pump(link)).catch(() => {});
    } catch {
      closeLink(link, { condition: 'amqp:internal-error', description: 'The configured broker did not confirm settlement.' });
      observe({ operation: 'settle', accepted: false, queue: link.queueName, outcome: 'unconfirmed' });
    }
  }
  for (const [event, operation] of [['accepted', 'complete'], ['modified', 'abandon'], ['rejected', 'deadLetter']]) {
    container.on(event, context => { if (deliveries.has(context.delivery)) track(settle(context, operation)).catch(() => {}); });
  }
  container.on('sender_close', context => { const link = links.get(context.sender); if (link) closeLink(link); });
  container.on('session_close', context => {
    for (const link of links.values()) if (link.sender.session === context.session) closeLink(link);
  });
  for (const event of ['connection_close', 'disconnected']) container.on(event, context => {
    for (const link of links.values()) if (link.connection === context.connection) closeLink(link);
  });
  return { open, entity,
    async dispose() {
      disposed = true;
      for (const link of [...links.values()]) closeLink(link);
      let timer;
      try { await Promise.race([Promise.allSettled([...pending]), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Receive backend cleanup remains unconfirmed')), timeoutMs + 5000);
      })]); } finally { clearTimeout(timer); }
      assert.equal(admitted, 0, 'Receive backend admission remains owned until actual cleanup');
    } };
}
